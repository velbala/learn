/**
 * drill — timed practice where the learner works by hand and submits a picture.
 *
 * The teach skill is for understanding. Drilling is for the other half of
 * learning maths: writing solutions out, getting faster and ironing out
 * recurring slips. Multiple choice is the wrong shape for that, so here the
 * learner solves each problem on paper or a tablet (for example Notability on
 * an iPad, synced to the laptop) and hands in an image of the work.
 *
 *   /next                   After a wrong or stuck problem the tutor pauses (no
 *                           timer) so the correction can be studied. /next
 *                           says "ready": the next problem and timer follow.
 *   /drill [topic or file]  Start a drill session (loads the `drill` skill).
 *   /done [image path]      Hand in work: stops the timer and sends a picture
 *                           of it to the tutor together with the time taken.
 *                           With no argument the picture is found in this
 *                           order, so nothing has to be snipped by hand:
 *                             1. a capture of the note-taking app's window
 *                                (Windows; Notability by default, set
 *                                PI_DRILL_WINDOW to another process name). The
 *                                window is brought forward for a moment so
 *                                the app syncs, then focus returns to pi.
 *                             2. an image on the clipboard
 *                             3. the newest recent screenshot file
 *                           `/done clipboard` skips the window capture.
 *   drill_timer (tool)      The tutor starts a countdown for a problem or a
 *                           whole set. It shows in the footer and announces
 *                           when time is up; work can still be handed in late.
 */

import { Text } from "@earendil-works/pi-tui"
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

function run(
  command: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    let stdout = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => (stdout += chunk))
    const timer = setTimeout(() => child.kill(), 60_000)
    child.on("error", () => {
      clearTimeout(timer)
      resolve({ code: null, stdout })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout })
    })
  })
}

/**
 * Run a PowerShell script passed as -EncodedCommand: no quoting problems, and
 * no script file, so a restrictive execution policy does not get in the way.
 */
function runPowerShell(script: string, env: Record<string, string>, sta = false) {
  const encoded = Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, "utf16le").toString("base64")
  const args = ["-NoProfile", "-NonInteractive", ...(sta ? ["-STA"] : []), "-EncodedCommand", encoded]
  return run("powershell.exe", args, env)
}

function isNonEmptyFile(file: string): boolean {
  try {
    return fs.statSync(file).size > 0
  } catch {
    return false
  }
}

/**
 * Capture one application's window to a PNG.
 *
 * Notability's desktop app only pulls new strokes from the iPad when its
 * window is activated, so a capture of a background window can be stale. The
 * script therefore:
 *   1. remembers the foreground window (the terminal running pi),
 *   2. brings the note window to the front, which triggers its sync,
 *   3. waits DRILL_SYNC_MS, then keeps capturing until two captures in a row
 *      are identical (the page has stopped changing), up to DRILL_MAX_MS,
 *   4. gives focus back to the window it started from.
 * It captures with PrintWindow, which renders the window itself rather than
 * copying the screen, so nothing else on screen can end up in the picture.
 * Prints the window title, which for Notability is the note's name.
 */
const CAPTURE_WINDOW_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class DrillWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

  // Windows only lets the foreground thread hand focus to another window, so
  // attach to it for the duration of the switch.
  public static bool Activate(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    IntPtr fg = GetForegroundWindow();
    if (fg == h) return true;
    uint me = GetCurrentThreadId();
    uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, IntPtr.Zero);
    bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    if (attached) AttachThreadInput(me, fgThread, false);
    return GetForegroundWindow() == h;
  }
}
"@
[void][DrillWin]::SetProcessDPIAware()
$p = Get-Process -Name $env:DRILL_WINDOW_PROCESS -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { exit 3 }
$h = $p.MainWindowHandle

function Get-WindowPng {
  $r = New-Object DrillWin+RECT
  [void][DrillWin]::GetWindowRect($h, [ref]$r)
  $w = $r.R - $r.L; $ht = $r.B - $r.T
  if ($w -lt 50 -or $ht -lt 50) { return $null }
  $bmp = New-Object System.Drawing.Bitmap $w, $ht
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = [DrillWin]::PrintWindow($h, $hdc, 2)
  $g.ReleaseHdc($hdc); $g.Dispose()
  if (-not $ok) { $bmp.Dispose(); return $null }
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return ,$ms.ToArray()
}

$previous = [DrillWin]::GetForegroundWindow()
$syncMs = [int]$env:DRILL_SYNC_MS
$maxMs = [int]$env:DRILL_MAX_MS
$png = $null
try {
  if ($syncMs -gt 0) {
    if ([DrillWin]::IsIconic($h)) { [void][DrillWin]::ShowWindow($h, 9) }
    [void][DrillWin]::Activate($h)
    Start-Sleep -Milliseconds $syncMs
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $md5 = [System.Security.Cryptography.MD5]::Create()
    $last = ''
    while ($true) {
      $png = Get-WindowPng
      if ($null -eq $png) { break }
      $hash = [System.BitConverter]::ToString($md5.ComputeHash($png))
      if ($hash -eq $last -or $clock.ElapsedMilliseconds -ge $maxMs) { break }
      $last = $hash
      Start-Sleep -Milliseconds 500
    }
  } else {
    if ([DrillWin]::IsIconic($h)) { [void][DrillWin]::ShowWindow($h, 4); Start-Sleep -Milliseconds 900 }
    $png = Get-WindowPng
  }
} finally {
  if ($syncMs -gt 0 -and $previous -ne [IntPtr]::Zero -and $previous -ne $h) { [void][DrillWin]::Activate($previous) }
}
if ($null -eq $png) { exit 5 }
[System.IO.File]::WriteAllBytes($env:DRILL_IMAGE_OUT, $png)
[Console]::Out.Write($p.MainWindowTitle)
`

/** Milliseconds from an environment variable holding seconds, within bounds. */
function secondsEnv(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name])
  return Math.round(1000 * (Number.isFinite(value) && value >= 0 ? Math.min(value, max) : fallback))
}

/** Capture the note-taking app's window. Returns its title, or undefined. */
async function saveAppWindowImage(outPath: string): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined
  const processName = (process.env.PI_DRILL_WINDOW || "Notability").replace(/\.exe$/i, "")
  // PI_DRILL_SYNC_SECONDS: how long to keep the note window in front before
  // capturing, so it can sync (default 2.5; 0 captures in the background
  // without touching focus). The capture then waits up to 6 s more for the
  // page to stop changing.
  const { code, stdout } = await runPowerShell(CAPTURE_WINDOW_SCRIPT, {
    DRILL_WINDOW_PROCESS: processName,
    DRILL_IMAGE_OUT: outPath,
    DRILL_SYNC_MS: String(secondsEnv("PI_DRILL_SYNC_SECONDS", 2.5, 30)),
    DRILL_MAX_MS: "6000",
  })
  if (code !== 0 || !isNonEmptyFile(outPath)) return undefined
  return stdout.replace(/\s*\|\s*Notability\s*$/, "").trim() || processName
}

/** Save the clipboard's image to `outPath` as PNG. False when there is none. */
async function saveClipboardImage(outPath: string): Promise<boolean> {
  if (process.platform === "win32") {
    // STA: the Windows clipboard API needs a single-threaded apartment.
    const script =
      "Add-Type -AssemblyName System.Windows.Forms, System.Drawing\n" +
      "$image = [System.Windows.Forms.Clipboard]::GetImage()\n" +
      "if ($null -eq $image) { exit 3 }\n" +
      "$image.Save($env:DRILL_IMAGE_OUT, [System.Drawing.Imaging.ImageFormat]::Png)"
    await runPowerShell(script, { DRILL_IMAGE_OUT: outPath }, true)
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
  return isNonEmptyFile(outPath)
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
  /** Short description for the learner, e.g. "Notability window" or a file name. */
  source: string
  /** Set when the picture is a capture of a whole app window: the note's title. */
  windowTitle?: string
}

function loadImageFile(file: string, source: string): WorkImage {
  const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()]
  if (!mimeType) throw new Error(`${file} is not a PNG, JPEG, WebP or GIF image.`)
  const bytes = fs.readFileSync(file)
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${file} is too large to send (${bytes.length} bytes).`)
  return { data: bytes.toString("base64"), mimeType, source }
}

async function findWorkImage(arg: string, cwd: string): Promise<WorkImage> {
  const clipboardOnly = /^(clip|clipboard)$/i.test(arg)
  if (arg && !clipboardOnly) {
    const file = path.resolve(cwd, arg.replace(/^@/, "").replace(/^"(.*)"$/, "$1"))
    if (!fs.existsSync(file)) throw new Error(`No file at ${file}.`)
    return loadImageFile(file, path.basename(file))
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-drill-"))
  try {
    if (!clipboardOnly) {
      const shot = path.join(dir, "window.png")
      const title = await saveAppWindowImage(shot)
      if (title) return { ...loadImageFile(shot, "Notability window"), windowTitle: title }
    }
    const clip = path.join(dir, "clipboard.png")
    if (await saveClipboardImage(clip)) return loadImageFile(clip, "clipboard")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const shot = newestRecentScreenshot()
  if (shot) return loadImageFile(shot, path.basename(shot))
  throw new Error(
    "No picture of your work found. Open the note in Notability on this computer and run /done again. " +
      "Or take a snip of it (Win+Shift+S on Windows, Cmd+Ctrl+Shift+4 on macOS) so it is on the clipboard, " +
      "or pass a file: /done path/to/work.png",
  )
}

// ── The extension ────────────────────────────────────────────────────────────

export default function drill(pi: ExtensionAPI) {
  let timer: Timer | undefined
  // Set by drill_timer 'review' after a wrong or stuck problem. While it is
  // set, 'start' is refused: the learner studies the correction for as long
  // as they need, and anything they send (normally /next) clears it.
  let reviewing = false

  pi.on("agent_start", async (_event, ctx) => {
    if (!reviewing) return
    reviewing = false
    ctx.ui.setStatus("drill", undefined)
  })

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
  function stopTimer(ctx: ExtensionContext, at = Date.now()): string | undefined {
    if (!timer) return undefined
    clearInterval(timer.interval)
    const elapsed = at - timer.startedAt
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
      "Pose a drill problem and start its countdown, or stop or check the countdown. 'start' shows the learner the " +
      "`problem` you pass and starts the clock at the same moment, so pass the whole problem statement there. The " +
      "countdown is shown to the learner, and they are told when time runs out. Call 'start' as the LAST thing in " +
      "the turn. The learner hands " +
      "in work with the /done command, which stops the timer by itself and reports the time taken: do not stop the " +
      "timer yourself unless the learner gives up or asks to pause. Call action 'review' as the last thing in a turn " +
      "that corrects wrong work or explains a problem the learner was stuck on: it pauses the drill until the learner " +
      "says they are ready (the /next command), and 'start' is refused until then.",
    promptSnippet: "Start or stop the learner's countdown timer for a drill problem or timed set",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("status"), Type.Literal("review")], {
        description:
          "'start' a new countdown (replaces any running one), 'stop' it, report its 'status', or 'review': pause " +
          "after a wrong or stuck problem until the learner is ready.",
      }),
      minutes: Type.Optional(
        Type.Number({ description: "Time limit in minutes for 'start'. Fractions are fine: 2.5 is 2 min 30 s." }),
      ),
      label: Type.Optional(Type.String({ description: "Short name shown next to the clock, e.g. 'Problem 3' or 'Full quiz'." })),
      problem: Type.Optional(
        Type.String({
          description:
            "REQUIRED for 'start': the complete problem statement, exactly as the learner should read it, in markdown " +
            "with LaTeX ($...$). This is what is shown to the learner as the problem, so it must stand on its own: " +
            "every function, number and instruction. Do not also repeat the problem in your message.",
        }),
      ),
    }),
    renderCall(args: any, theme: any) {
      let text = theme.fg("toolTitle", theme.bold("drill_timer ")) + theme.fg("muted", String(args.action ?? ""))
      if (args.label) text += theme.fg("dim", ` ${args.label}`)
      if (args.action === "start" && args.problem) text += `\n\n${args.problem}\n`
      return new Text(text, 0, 0)
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.action === "review") {
        stopTimer(ctx)
        reviewing = true
        ctx.ui.setStatus("drill", ctx.ui.theme.fg("warning", "⏸ Reviewing: no timer. Run /next when you are ready"))
        return {
          content: [
            {
              type: "text",
              text:
                "Review pause on. No timer is running. End your turn now without posing a problem: the learner " +
                "reads the correction for as long as they need and runs /next (or says they are ready) to continue.",
            },
          ],
          details: { action: "review" },
        }
      }
      if (params.action === "start") {
        if (reviewing) {
          throw new Error(
            "drill_timer: the learner is still reviewing the last correction. Do not pose the next problem or start " +
              "a timer in this turn. End your turn; they will run /next when they are ready.",
          )
        }
        // A timer once started with no problem on screen: the learner sat
        // watching a countdown for nothing. The problem travels with the call.
        if (String(params.problem ?? "").trim().length < 10) {
          throw new Error(
            "drill_timer: 'start' needs `problem`: the complete problem statement the learner should solve. " +
              "The learner only sees a problem if it is passed here. Call start again with it.",
          )
        }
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
    description: "Hand in your work: captures your Notability window (or a clipboard snip, or /done <file>) and stops the timer",
    handler: async (args, ctx) => {
      // The learner's time ends when they run /done, not when the capture
      // (which waits for the note app to sync) has finished.
      const handedInAt = Date.now()
      ctx.ui.notify("Getting your work…", "info")
      let image: WorkImage
      try {
        image = await findWorkImage((args ?? "").trim(), ctx.cwd)
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error")
        return // the timer keeps running: nothing was handed in
      }
      const timing = stopTimer(ctx, handedInAt)
      const what = image.windowTitle
        ? `The attached image is a capture of my Notability window (note: "${image.windowTitle}"). It shows the part ` +
          "of the page that is on screen, so it can include app toolbars, printed problem text and work from earlier " +
          "problems: find the handwriting for the current problem. If that work is missing or cut off, tell me to " +
          "scroll it into view and run /done again rather than guessing."
        : "Here is my handwritten work for the current problem (image attached)."
      const text = what + (timing ? `\nTiming — ${timing}.` : "") + "\nCheck it line by line as the drill skill describes."
      ctx.ui.notify(`Handed in your work (${image.source}).`, "info")
      const content = [
        { type: "text" as const, text },
        { type: "image" as const, data: image.data, mimeType: image.mimeType },
      ]
      if (ctx.isIdle()) pi.sendUserMessage(content)
      else pi.sendUserMessage(content, { deliverAs: "followUp" })
    },
  })

  pi.registerCommand("next", {
    description: "Done reviewing the correction: get the next drill problem and start its timer",
    handler: async (args, ctx) => {
      const extra = (args ?? "").trim()
      const text =
        "I have finished looking over the correction and I am ready. Pose the next problem and start its timer." +
        (extra ? `\n${extra}` : "")
      if (ctx.isIdle()) pi.sendUserMessage(text)
      else ctx.ui.notify("Wait for the current reply to finish, then run /next again.", "warning")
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
