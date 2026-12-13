#!/usr/bin/env node
/**
 * Study page server — a web front end for the tutor, in place of the terminal.
 *
 * Run it from the folder you study in (the one that contains .pi/):
 *
 *     node .pi/app/server.mjs
 *
 * It starts `pi --mode rpc` in that folder, serves the page at
 * http://127.0.0.1:4317 and relays between the two:
 *
 *     GET  /            the page (index.html next to this file)
 *     GET  /events      server-sent events: every JSON line pi prints
 *     POST /send        one RPC command or extension-UI response for pi
 *     GET  /file?path=  an image inside the study folder (lesson diagrams)
 *     POST /upload      a page image rendered from a PDF by the page
 *     POST /restart     start pi again after it exited
 *
 * No dependencies. It listens on 127.0.0.1 only, and refuses requests whose
 * Host or Origin is not this server, so other web pages cannot drive it.
 *
 * Environment:
 *     PI_STUDY_PORT   port (default 4317)
 *     PI_STUDY_CMD    command that speaks pi's RPC protocol (default "pi --mode rpc --continue")
 *     PI_STUDY_OPEN   set to 0 to not open the browser
 */

import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const PORT = Number(process.env.PI_STUDY_PORT) || 4317
const HOST = "127.0.0.1"
// --continue: restarting the server picks the last session in this folder back
// up (the page's "New session" button starts a fresh one).
const PI_COMMAND = process.env.PI_STUDY_CMD || "pi --mode rpc --continue"
const ROOT = process.cwd()
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ALLOWED_HOSTS = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`])
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
const MAX_COMMAND_BYTES = 30 * 1024 * 1024 // a command can carry a pasted image
const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
}
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"])

// ── pi ───────────────────────────────────────────────────────────────────────

/** @type {import("node:child_process").ChildProcess | undefined} */
let pi
/** Dialogs pi is waiting on, so a reloaded page can show them again. */
const pendingDialogs = new Map()
/** Footer statuses (timer, log file), by key. */
const statuses = new Map()
/** @type {Set<http.ServerResponse>} */
const clients = new Set()

function broadcast(event) {
  const frame = `data: ${JSON.stringify(event)}\n\n`
  for (const client of clients) client.write(frame)
}

function handlePiLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  if (event.type === "extension_ui_request") {
    if (DIALOG_METHODS.has(event.method)) pendingDialogs.set(event.id, event)
    else if (event.method === "setStatus") {
      if (event.statusText === undefined || event.statusText === null) statuses.delete(event.statusKey)
      else statuses.set(event.statusKey, event.statusText)
    }
  }
  broadcast(event)
}

function startPi() {
  pendingDialogs.clear()
  statuses.clear()
  // The command is fixed configuration, never request data, so running it
  // through the shell (needed for pi.cmd on Windows) is safe.
  const child = spawn(PI_COMMAND, { cwd: ROOT, shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  pi = child
  let buffer = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "")
      buffer = buffer.slice(newline + 1)
      if (line) handlePiLine(line)
    }
  })
  let stderrTail = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-2000)
    process.stderr.write(chunk)
  })
  child.on("error", (error) => {
    if (pi === child) pi = undefined
    broadcast({ type: "server_pi_exit", message: `Could not start pi: ${error.message}` })
  })
  child.on("close", (code) => {
    if (pi !== child) return
    pi = undefined
    pendingDialogs.clear()
    broadcast({ type: "server_pi_exit", message: `pi stopped (exit code ${code}). ${stderrTail.trim().split("\n").pop() || ""}` })
  })
  broadcast({ type: "server_pi_start" })
}

function sendToPi(command) {
  if (!pi || !pi.stdin.writable) return false
  if (command.type === "extension_ui_response") pendingDialogs.delete(command.id)
  pi.stdin.write(`${JSON.stringify(command)}\n`)
  return true
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

function reply(res, status, body, type = "application/json") {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
  res.end(payload)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error("too large"))
        req.destroy()
      } else chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

/** A path inside the study folder, or undefined if it would escape it. */
function insideRoot(relative) {
  const resolved = path.resolve(ROOT, relative)
  const rel = path.relative(ROOT, resolved)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined
  return resolved
}

const server = http.createServer(async (req, res) => {
  try {
    if (!ALLOWED_HOSTS.has(req.headers.host || "")) return reply(res, 403, { error: "bad host" })
    const url = new URL(req.url || "/", `http://${req.headers.host}`)

    if (req.method === "GET") {
      if (url.pathname === "/") {
        return reply(res, 200, fs.readFileSync(path.join(HERE, "index.html")), "text/html; charset=utf-8")
      }
      if (url.pathname === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" })
        clients.add(res)
        req.on("close", () => clients.delete(res))
        res.write(
          `data: ${JSON.stringify({
            type: "server_hello",
            folder: ROOT,
            running: Boolean(pi),
            statuses: Object.fromEntries(statuses),
            pendingDialogs: [...pendingDialogs.values()],
          })}\n\n`,
        )
        return
      }
      if (url.pathname === "/file") {
        const file = insideRoot(url.searchParams.get("path") || "")
        const type = file && IMAGE_TYPES[path.extname(file).toLowerCase()]
        if (!file || !type || !fs.existsSync(file) || !fs.statSync(file).isFile()) return reply(res, 404, { error: "not found" })
        return reply(res, 200, fs.readFileSync(file), type)
      }
      return reply(res, 404, { error: "not found" })
    }

    if (req.method === "POST") {
      // Only this page may post: same origin, plus a header a cross-site form cannot set.
      const origin = req.headers.origin
      if ((origin && !ALLOWED_HOSTS.has(origin.replace(/^http:\/\//, ""))) || req.headers["x-study"] !== "1") {
        return reply(res, 403, { error: "bad origin" })
      }
      if (url.pathname === "/send") {
        const command = JSON.parse((await readBody(req, MAX_COMMAND_BYTES)).toString("utf8"))
        if (!command || typeof command.type !== "string") return reply(res, 400, { error: "bad command" })
        return sendToPi(command) ? reply(res, 200, { ok: true }) : reply(res, 503, { error: "pi is not running" })
      }
      if (url.pathname === "/restart") {
        if (!pi) startPi()
        return reply(res, 200, { ok: true })
      }
      if (url.pathname === "/upload") {
        const dir = url.searchParams.get("dir") || ""
        const name = url.searchParams.get("name") || ""
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/.test(dir) || dir.startsWith(".") || !/^page-\d{1,4}\.png$/.test(name)) {
          return reply(res, 400, { error: "bad name" })
        }
        const body = await readBody(req, MAX_UPLOAD_BYTES)
        const isPng = body.length > 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        if (!isPng) return reply(res, 400, { error: "not a PNG" })
        const folder = path.join(ROOT, dir)
        fs.mkdirSync(folder, { recursive: true })
        fs.writeFileSync(path.join(folder, name), body)
        return reply(res, 200, { ok: true, path: `${dir}/${name}` })
      }
      return reply(res, 404, { error: "not found" })
    }
    reply(res, 405, { error: "method not allowed" })
  } catch (error) {
    reply(res, 400, { error: String(error?.message || error) })
  }
})

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is in use. The study page may already be running: open http://${HOST}:${PORT}`)
  } else console.error(error.message)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  const address = `http://${HOST}:${PORT}`
  console.log(`Study page: ${address}\nFolder:     ${ROOT}\nKeep this window open while you study. Ctrl+C stops it.`)
  startPi()
  if (process.env.PI_STUDY_OPEN !== "0") {
    const opener = process.platform === "win32" ? `start "" "${address}"` : process.platform === "darwin" ? `open "${address}"` : `xdg-open "${address}"`
    spawn(opener, { shell: true, stdio: "ignore", detached: true }).on("error", () => {})
  }
})

function shutdown() {
  if (pi) pi.kill()
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
