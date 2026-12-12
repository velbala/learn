/**
 * drill — timed practice where the learner works by hand and submits a picture.
 *
 * The teach skill is for understanding. Drilling is for the other half of
 * learning maths: writing solutions out, getting faster and ironing out
 * recurring slips. Multiple choice is the wrong shape for that, so here the
 * learner solves each problem on paper or a tablet (for example Notability on
 * an iPad, synced to the laptop) and hands in an image of the work.
 *
 *   /drill [topic or file]  Start a drill session (loads the `drill` skill).
 *   /done [image path]      Hand in work: stops the timer and sends the image
 *                           to the tutor together with the time taken. With no
 *                           path, the image comes from the clipboard (take a
 *                           snip of the work first: Win+Shift+S on Windows),
 *                           or else from the newest recent screenshot file.
 *   drill_timer (tool)      The tutor starts a countdown for a problem or a
 *                           whole set. It shows in the footer and announces
 *                           when time is up; work can still be handed in late.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Type } from "typebox"

const STATUS_KEY = "drill"
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
}
/** A screenshot file counts as "the work just snipped" only if it is this recent. */
const RECENT_SCREENSHOT_MS = 10 * 60_000
const MAX_IMAGE_BYTES = 15_000_000

interface Timer {
  label: string
  startedAt: number
  limitMs: number
  announced: boolean
  interval: ReturnType<typeof setInterval>
}

function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

// ── Getting the image ────────────────────────────────────────────────────────

function run(command: string, args: string[], env: Record<string, string> = {}): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: "ignore", windowsHide: true })
    const timer = setTimeout(() => child.kill(), 15_000)
    child.on("error", () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/** Save the clipboard's image to `outPath` as PNG. False when there is none. */
async function saveClipboardImage(outPath: string): Promise<boolean> {
  if (process.platform === "win32") {
    // -STA: the Windows clipboard API needs a single-threaded apartment.
    const script =
      "Add-Type -AssemblyName System.Windows.Forms, System.Drawing; " +
      "$image = [System.Windows.Forms.Clipboard]::GetImage(); " +
      "if ($null -eq $image) { exit 3 }; " +
      "$image.Save($env:DRILL_IMAGE_OUT, [System.Drawing.Imaging.ImageFormat]::Png)"
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
      DRILL_IMAGE_OUT: outPath,
    })
  } else if (process.platform === "darwin") {
    const script =
      "set png to the clipboard as «class PNGf»\n" +
      "set f to open for access POSIX file (system attribute \"DRILL_IMAGE_OUT\") with write permission\n" +
      "set eof f to 0\nwrite png to f\nclose access f"
    await run("osascript", ["-e", script], { DRILL_IMAGE_OUT: outPath })
  } else {
    const shell = 'wl-paste --type image/png > "$DRILL_IMAGE_OUT" 2>/dev/null || xclip -selection clipboard -t image/png -o > "$DRILL_IMAGE_OUT"'
    await run("sh", ["-c", shell], { DRILL_IMAGE_OUT: outPath })
  }
  try {
    return fs.statSync(outPath).size > 0
  } catch {
    return false
  }
}

/** The newest image saved to a screenshots folder in the last few minutes. */
function newestRecentScreenshot(): string | undefined {
  const home = os.homedir()
  const dirs = [
    path.join(home, "Pictures", "Screenshots"),
    path.join(home, "OneDrive", "Pictures", "Screenshots"),
    path.join(home, "Desktop"),
  ]
  let best: { file: string; mtime: number } | undefined
  for (const dir of dirs) {
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!IMAGE_TYPES[path.extname(name).toLowerCase()]) continue
      const file = path.join(dir, name)
      try {
        const mtime = fs.statSync(file).mtimeMs
        if (Date.now() - mtime < RECENT_SCREENSHOT_MS && (!best || mtime > best.mtime)) best = { file, mtime }
      } catch {
        // unreadable entry — skip
      }
    }
  }
  return best?.file
}

interface WorkImage {
  data: string
  mimeType: string
  source: string
}

function loadImageFile(file: string, source: string): WorkImage {
  const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()]
  if (!mimeType) throw new Error(`${file} is not a PNG, JPEG, WebP or GIF image.`)
  const bytes = fs.readFileSync(file)
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${file} is too large to send (${bytes.length} bytes).`)
  return { data: bytes.toString("base64"), mimeType, source }
}

async function findWorkImage(arg: string, cwd: string): Promise<WorkImage> {
  if (arg) {
    const file = path.resolve(cwd, arg.replace(/^@/, "").replace(/^"(.*)"$/, "$1"))
    if (!fs.existsSync(file)) throw new Error(`No file at ${file}.`)
    return loadImageFile(file, path.basename(file))
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-drill-"))
  try {
    const clip = path.join(dir, "clipboard.png")
    if (await saveClipboardImage(clip)) return loadImageFile(clip, "clipboard")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const shot = newestRecentScreenshot()
  if (shot) return loadImageFile(shot, path.basename(shot))
  throw new Error(
    "No picture of your work found. Take a snip of it first (Win+Shift+S on Windows, Cmd+Ctrl+Shift+4 on macOS) " +
      "so it is on the clipboard, then run /done again. Or pass a file: /done path/to/work.png",
  )
}

// ── The extension ────────────────────────────────────────────────────────────

export default function drill(pi: ExtensionAPI) {
  let timer: Timer | undefined

  function showTimer(ctx: ExtensionContext): void {
    if (!timer) return
    const elapsed = Date.now() - timer.startedAt
    const over = elapsed - timer.limitMs
    const theme = ctx.ui.theme
    const text =
      over > 0
        ? theme.fg("error", `⏱ ${timer.label}: time is up, +${clock(over)} over`)
        : theme.fg("accent", `⏱ ${timer.label}: ${clock(timer.limitMs - elapsed)} left`)
    ctx.ui.setStatus(STATUS_KEY, text)
    if (over > 0 && !timer.announced) {
      timer.announced = true
      ctx.ui.notify(`Time is up for ${timer.label}. Finish your line, then run /done.`, "warning")
    }
  }

  /** Stop the running timer and describe how it went. Undefined if none ran. */
  function stopTimer(ctx: ExtensionContext): string | undefined {
    if (!timer) return undefined
    clearInterval(timer.interval)
    const elapsed = Date.now() - timer.startedAt
    const over = elapsed - timer.limitMs
    const summary =
      `${timer.label}: took ${clock(elapsed)} of a ${clock(timer.limitMs)} limit` +
      (over > 0 ? ` (over by ${clock(over)})` : ` (${clock(-over)} to spare)`)
    timer = undefined
    ctx.ui.setStatus(STATUS_KEY, undefined)
    return summary
  }

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer.interval)
    timer = undefined
  })

  pi.registerTool({
    name: "drill_timer",
    label: "Drill Timer",
    description:
      "Start, stop or check the countdown for a drill problem or a whole timed set. The countdown is shown to the " +
      "learner in the footer, and they are told when time runs out. Call drill_timer with action 'start' as the LAST " +
      "thing in the turn that poses the problem, so the clock starts when the learner can read it. The learner hands " +
      "in work with the /done command, which stops the timer by itself and reports the time taken: do not stop the " +
      "timer yourself unless the learner gives up or asks to pause.",
    promptSnippet: "Start or stop the learner's countdown timer for a drill problem or timed set",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("status")], {
        description: "'start' a new countdown (replaces any running one), 'stop' it, or report its 'status'.",
      }),
      minutes: Type.Optional(
        Type.Number({ description: "Time limit in minutes for 'start'. Fractions are fine: 2.5 is 2 min 30 s." }),
      ),
      label: Type.Optional(Type.String({ description: "Short name shown next to the clock, e.g. 'Problem 3' or 'Full quiz'." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.action === "start") {
        const minutes = Number(params.minutes)
        if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
          throw new Error("drill_timer: 'start' needs `minutes` between 0 and 600.")
        }
        stopTimer(ctx)
        const label = String(params.label ?? "").trim() || "Drill"
        timer = {
          label,
          startedAt: Date.now(),
          limitMs: Math.round(minutes * 60_000),
          announced: false,
          interval: setInterval(() => showTimer(ctx), 1000),
        }
        showTimer(ctx)
        return {
          content: [
            {
              type: "text",
              text: `Timer started: ${label}, ${clock(timer.limitMs)}. The learner hands in work with /done. End your turn now.`,
            },
          ],
          details: { action: "start", label, limitMs: timer.limitMs },
        }
      }
      if (params.action === "stop") {
        const summary = stopTimer(ctx)
        return {
          content: [{ type: "text", text: summary ? `Timer stopped. ${summary}.` : "No timer was running." }],
          details: { action: "stop" },
        }
      }
      const text = timer
        ? `${timer.label}: ${clock(Date.now() - timer.startedAt)} elapsed of a ${clock(timer.limitMs)} limit.`
        : "No timer is running."
      return { content: [{ type: "text", text }], details: { action: "status" } }
    },
  })

  pi.registerCommand("done", {
    description: "Hand in your work: sends a picture of it (clipboard snip, or /done <file>) and stops the timer",
    handler: async (args, ctx) => {
      let image: WorkImage
      try {
        image = await findWorkImage((args ?? "").trim(), ctx.cwd)
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error")
        return // the timer keeps running: nothing was handed in
      }
      const timing = stopTimer(ctx)
      const text =
        "Here is my handwritten work for the current problem (image attached)." +
        (timing ? `\nTiming — ${timing}.` : "") +
        "\nCheck it line by line as the drill skill describes."
      ctx.ui.notify(`Handed in your work (${image.source}).`, "info")
      const content = [
        { type: "text" as const, text },
        { type: "image" as const, data: image.data, mimeType: image.mimeType },
      ]
      if (ctx.isIdle()) pi.sendUserMessage(content)
      else pi.sendUserMessage(content, { deliverAs: "followUp" })
    },
  })

  pi.registerCommand("drill", {
    description: "Start timed practice: /drill <topic, or @file with the problems>",
    handler: async (args, ctx) => {
      const topic = (args ?? "").trim()
      const text = `/skill:drill ${topic || "Ask me what I want to practise."}`
      if (ctx.isIdle()) pi.sendUserMessage(text, { expandPromptTemplates: true })
      else ctx.ui.notify("Wait for the current reply to finish, then run /drill again.", "warning")
    },
  })
}
