/**
 * svg_render.mjs — render an SVG file to a PNG with an installed Chromium-family
 * browser (Chrome, Chromium or Edge) through puppeteer-core, which is already
 * installed as a dependency of @mermaid-js/mermaid-cli.
 *
 * This is the SVG renderer on Windows, where rsvg-convert and ImageMagick are
 * usually absent, and the last fallback on macOS/Linux. It runs as its own Node
 * process so a browser crash or hang cannot take the pi session down with it.
 *
 *   node svg_render.mjs <browser-executable> <input.svg> <output.png>
 *
 * Exits 0 on success. On failure it prints the reason to stderr and exits 1.
 */

import { readFileSync } from "node:fs"
import puppeteer from "puppeteer-core"

const [, , executablePath, svgPath, outPath] = process.argv
if (!executablePath || !svgPath || !outPath) {
  console.error("usage: node svg_render.mjs <browser-executable> <input.svg> <output.png>")
  process.exit(1)
}

const SCALE = 2 // match rsvg-convert -z 2: twice the intrinsic size, for crisp text

const source = readFileSync(svgPath, "utf8")
let browser
try {
  browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: SCALE })
  await page.setContent('<!doctype html><html><body style="margin:0;background:white"></body></html>')

  // Parse strictly as XML so malformed SVG is reported back to the author
  // (as rsvg-convert does) instead of being silently repaired by the HTML parser.
  const problem = await page.evaluate((text) => {
    const doc = new DOMParser().parseFromString(text, "image/svg+xml")
    const err = doc.querySelector("parsererror")
    if (err) return err.textContent || "SVG is not well-formed XML."
    const root = doc.documentElement
    if (!root || root.localName !== "svg") return "The document's root element is not <svg>."
    const svg = document.importNode(root, true)
    svg.style.display = "block"
    document.body.appendChild(svg)
    return null
  }, source)
  if (problem) throw new Error(problem.trim())

  const el = await page.$("svg")
  const box = el && (await el.boundingBox())
  if (!el || !box || box.width < 1 || box.height < 1) {
    throw new Error("The SVG has no visible size. Give the <svg> element a width/height or a viewBox.")
  }
  await page.setViewport({
    width: Math.ceil(box.x + box.width),
    height: Math.ceil(box.y + box.height),
    deviceScaleFactor: SCALE,
  })
  await el.screenshot({ path: outPath, type: "png" })
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
}
