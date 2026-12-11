/**
 * subagent — a portable `subagent` tool that works on Windows, macOS and Linux.
 *
 * The learning system delegates to three subagents (`researcher`,
 * `mermaid-maker`, `svg-maker`, defined in `.pi/agents/*.md`). Upstream relies
 * on the `pi-interactive-subagents` extension for that, which runs each
 * subagent in a tmux pane — and tmux does not exist on native Windows.
 *
 * This extension fills the gap with no terminal multiplexer at all: each
 * subagent is a headless child `pi` process (`pi --mode json -p`) whose final
 * assistant message is returned as the tool result. The call blocks until the
 * subagent finishes; progress is shown in the tool row while it runs.
 *
 * It reads the same agent files and the same frontmatter as
 * `pi-interactive-subagents`:
 *
 *   name, description   identity
 *   tools               strict allowlist; only the extensions backing the
 *                       listed tools are loaded into the child
 *   model               "provider/model-id"; falls back to the parent
 *                       session's model when that model is not available
 *   thinking            thinking level for the child
 *   system-prompt       "append" | "replace" — pass the body as the child's
 *                       system prompt; otherwise it is prepended to the task
 *
 * ── Coexistence ─────────────────────────────────────────────────────────────
 * If `pi-interactive-subagents` is installed (macOS/Linux with tmux), it owns
 * the `subagent` tool and this extension stays out of the way. Project-local
 * extensions load BEFORE global ones, so that can only be known once every
 * factory has run: registration is deferred to `session_start`.
 *
 * ── Tool extensions ─────────────────────────────────────────────────────────
 * A child is launched with `--no-extensions` plus one `-e <path>` per
 * extension-backed tool in its allowlist. Other extensions can teach this one
 * about more tools through `globalThis.__pi_learn_subagents
 * .registerToolExtension(name, path)` — the same shape as the hook
 * `pi-interactive-subagents` exposes.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { Type } from "typebox"

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url))
const EXTENSIONS_DIR = path.dirname(EXT_DIR)

const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"])

/** Extension-backed tools this project ships: tool name → extension file. */
const toolExtensions = new Map<string, string>([
  ["web_search", path.join(EXT_DIR, "tools", "web_tools.ts")],
  ["web_fetch", path.join(EXT_DIR, "tools", "web_tools.ts")],
  ["write_mermaid", path.join(EXTENSIONS_DIR, "visual-tools", "tools", "mermaid_tools.ts")],
  ["edit_mermaid", path.join(EXTENSIONS_DIR, "visual-tools", "tools", "mermaid_tools.ts")],
  ["render_mermaid", path.join(EXTENSIONS_DIR, "visual-tools", "tools", "mermaid_tools.ts")],
  ["write_svg", path.join(EXTENSIONS_DIR, "visual-tools", "tools", "svg_tools.ts")],
  ["edit_svg", path.join(EXTENSIONS_DIR, "visual-tools", "tools", "svg_tools.ts")],
  ["render_svg", path.join(EXTENSIONS_DIR, "visual-tools", "tools", "svg_tools.ts")],
])

function registerToolExtension(name: string, extensionPath: string): void {
  if (BUILTIN_TOOLS.has(name)) throw new Error(`"${name}" is a built-in tool and cannot be re-registered.`)
  toolExtensions.set(name, extensionPath)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(globalThis as any).__pi_learn_subagents = { registerToolExtension }

// ── Agent definitions ────────────────────────────────────────────────────────

interface AgentDef {
  name: string
  description: string
  tools?: string[]
  model?: string
  thinking?: string
  systemPromptMode?: "append" | "replace"
  body: string
  filePath: string
}

/** Parse `key: value` frontmatter between leading `---` fences. */
function parseAgentFile(filePath: string): AgentDef | undefined {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch {
    return undefined
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/^﻿/, ""))
  if (!match) return undefined
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, "$2")
  }
  if (!meta.name) return undefined
  const mode = meta["system-prompt"]
  return {
    name: meta.name,
    description: meta.description ?? "",
    tools: meta.tools
      ? meta.tools
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined,
    model: meta.model || undefined,
    thinking: meta.thinking || undefined,
    systemPromptMode: mode === "append" || mode === "replace" ? mode : undefined,
    body: match[2].trim(),
    filePath,
  }
}

/** User-level agents first, then project agents, so project definitions win. */
function discoverAgents(cwd: string): Map<string, AgentDef> {
  const userDir = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "agents")
  const agents = new Map<string, AgentDef>()
  for (const dir of [userDir, path.join(cwd, ".pi", "agents")]) {
    let files: string[]
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"))
    } catch {
      continue
    }
    for (const file of files.sort()) {
      const agent = parseAgentFile(path.join(dir, file))
      if (agent) agents.set(agent.name, agent)
    }
  }
  return agents
}

// ── Launching the child ──────────────────────────────────────────────────────

/**
 * How to start another pi. Re-running the current script with the current
 * runtime avoids the `pi.cmd` shim on Windows, which `spawn` cannot execute
 * without a shell.
 */
function piInvocation(args: string[]): { command: string; args: string[] } {
  const script = process.argv[1]
  const isBunVirtual =
    script !== undefined && (script.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script))
  if (script && !isBunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] }
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(path.basename(process.execPath).toLowerCase())
  if (!isGenericRuntime) return { command: process.execPath, args }
  return { command: "pi", args }
}

interface ModelLike {
  provider: string
  id: string
}

/** The agent's model if it is usable here, else the parent session's model. */
function resolveModel(
  wanted: string | undefined,
  available: ModelLike[],
  current: ModelLike | undefined,
): { model?: string; note?: string } {
  const currentId = current ? `${current.provider}/${current.id}` : undefined
  if (!wanted) return { model: currentId }
  if (available.some((m) => `${m.provider}/${m.id}` === wanted)) return { model: wanted }
  if (!currentId) return { model: wanted }
  return { model: currentId, note: `model ${wanted} is not available here; used ${currentId} instead` }
}

interface ChildMessage {
  role?: string
  content?: unknown
  stopReason?: string
  errorMessage?: string
}

function textOf(message: ChildMessage): string {
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return ""
  return message.content
    .filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim()
}

function toolCallsOf(message: ChildMessage): string[] {
  if (!Array.isArray(message.content)) return []
  return message.content
    .filter((p) => p?.type === "toolCall" && typeof p.name === "string")
    .map((p) => p.name as string)
}

interface RunOutcome {
  output: string
  turns: number
  toolCalls: number
  exitCode: number | null
  stderr: string
  errorMessage?: string
  aborted: boolean
}

function runChild(
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  onProgress: (status: string) => void,
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const invocation = piInvocation(args)
    const outcome: RunOutcome = { output: "", turns: 0, toolCalls: 0, exitCode: null, stderr: "", aborted: false }
    const proc = spawn(invocation.command, invocation.args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })

    const handleLine = (line: string) => {
      if (!line.trim()) return
      let event: { type?: string; message?: ChildMessage }
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (event.type !== "message_end" || event.message?.role !== "assistant") return
      outcome.turns++
      const text = textOf(event.message)
      if (text) outcome.output = text
      if (event.message.stopReason === "error" && event.message.errorMessage) {
        outcome.errorMessage = event.message.errorMessage
      }
      const calls = toolCallsOf(event.message)
      outcome.toolCalls += calls.length
      if (calls.length > 0) onProgress(`turn ${outcome.turns}: ${calls.join(", ")}`)
    }

    // JSONL framing: split on LF only (see pi's docs/json.md).
    let buffer = ""
    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf("\n")
      while (nl !== -1) {
        handleLine(buffer.slice(0, nl).replace(/\r$/, ""))
        buffer = buffer.slice(nl + 1)
        nl = buffer.indexOf("\n")
      }
    })
    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => {
      outcome.stderr = (outcome.stderr + chunk).slice(-8000)
    })

    const abort = () => {
      outcome.aborted = true
      proc.kill()
    }
    if (signal?.aborted) abort()
    else signal?.addEventListener("abort", abort, { once: true })

    proc.on("error", (err) => {
      signal?.removeEventListener("abort", abort)
      outcome.errorMessage = `Could not start pi: ${err.message}`
      resolve(outcome)
    })
    proc.on("close", (code) => {
      signal?.removeEventListener("abort", abort)
      if (buffer) handleLine(buffer)
      outcome.exitCode = code
      resolve(outcome)
    })
  })
}

// ── The tool ─────────────────────────────────────────────────────────────────

const SubagentParams = Type.Object({
  agent: Type.String({ description: "Name of the agent to run, e.g. 'researcher', 'mermaid-maker' or 'svg-maker'." }),
  task: Type.String({
    description:
      "The complete task for the subagent. It starts with no knowledge of this conversation, so include everything it needs.",
  }),
  model: Type.Optional(Type.String({ description: "Model override as 'provider/model-id' (overrides the agent's default)." })),
})

function registerSubagentTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Run a specialised subagent in its own isolated pi process and return its final message. " +
      "The call blocks until the subagent finishes. Agents are defined in .pi/agents/*.md " +
      "(for example researcher, mermaid-maker, svg-maker). The subagent sees none of this " +
      "conversation: put everything it needs in `task`.",
    promptSnippet: "Delegate a self-contained task to a named subagent (researcher, mermaid-maker, svg-maker)",
    parameters: SubagentParams,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const agents = discoverAgents(ctx.cwd)
      const agent = agents.get(params.agent)
      if (!agent) {
        const names = [...agents.keys()].join(", ") || "none found"
        throw new Error(`Unknown agent "${params.agent}". Available agents: ${names}.`)
      }

      const notes: string[] = []
      const args = ["--mode", "json", "-p", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates"]
      args.push("--no-context-files", "--no-mcp", "--no-approve")

      if (agent.tools) {
        const allowed: string[] = []
        const extensions = new Set<string>()
        for (const tool of agent.tools) {
          if (BUILTIN_TOOLS.has(tool)) {
            allowed.push(tool)
            continue
          }
          const extension = toolExtensions.get(tool)
          if (extension && fs.existsSync(extension)) {
            allowed.push(tool)
            extensions.add(extension)
          } else {
            notes.push(`tool ${tool} is not available in this setup and was skipped`)
          }
        }
        for (const extension of extensions) args.push("-e", extension)
        if (allowed.length > 0) args.push("--tools", allowed.join(","))
        else args.push("--no-tools")
      }

      const resolved = resolveModel(params.model ?? agent.model, ctx.modelRegistry.getAvailable(), ctx.model)
      if (resolved.model) args.push("--model", resolved.model)
      if (resolved.note) notes.push(resolved.note)
      if (agent.thinking) args.push("--thinking", agent.thinking)

      let task = `Task: ${params.task}`
      let promptDir: string | undefined
      if (agent.body && agent.systemPromptMode) {
        // A file keeps long prompts off the command line (Windows caps it at ~32k chars).
        promptDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"))
        const promptPath = path.join(promptDir, "system-prompt.md")
        fs.writeFileSync(promptPath, agent.body, "utf8")
        args.push(agent.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt", promptPath)
      } else if (agent.body) {
        task = `${agent.body}\n\n${task}`
      }
      args.push("--", task)

      const started = Date.now()
      const progress = (status: string) =>
        onUpdate?.({
          content: [{ type: "text", text: `${agent.name} — ${status}` }],
          details: { agent: agent.name, model: resolved.model, status },
        })
      progress("starting")

      let outcome: RunOutcome
      try {
        outcome = await runChild(args, ctx.cwd, signal, progress)
      } finally {
        if (promptDir) fs.rmSync(promptDir, { recursive: true, force: true })
      }

      if (outcome.aborted) throw new Error(`Subagent ${agent.name} was aborted.`)
      if (!outcome.output) {
        const reason =
          outcome.errorMessage || outcome.stderr.trim().split(/\r?\n/).slice(-15).join("\n") || "it produced no output"
        throw new Error(`Subagent ${agent.name} failed (exit code ${outcome.exitCode}): ${reason}`)
      }

      const seconds = Math.round((Date.now() - started) / 1000)
      const footer = notes.length > 0 ? `\n\n(Note from the subagent runner: ${notes.join("; ")}.)` : ""
      return {
        content: [{ type: "text", text: outcome.output + footer }],
        details: {
          agent: agent.name,
          model: resolved.model,
          status: `done in ${seconds}s, ${outcome.turns} turns, ${outcome.toolCalls} tool calls`,
          notes,
        },
      }
    },
  })
}

export default function (pi: ExtensionAPI) {
  let registered = false
  pi.on("session_start", async () => {
    if (registered) return
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((globalThis as any).__pi_interactive_subagents) return // tmux-based subagents own the tool
    registered = true
    registerSubagentTool(pi)
  })
}
