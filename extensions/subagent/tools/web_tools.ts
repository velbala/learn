/**
 * web_tools — `web_search` and `web_fetch` for the researcher subagent.
 *
 * The researcher agent (agents/researcher.md) lists these two tools, but
 * upstream gets them from private global extensions that are not part of the
 * repository. This file supplies dependency-free versions that work on any
 * platform with no API key:
 *
 *   web_search — returns titles, URLs and snippets. Uses a search API when a
 *                key is set in the environment (BRAVE_API_KEY for Brave
 *                Search, or TAVILY_API_KEY for Tavily). With no key it falls
 *                back to DuckDuckGo's no-JavaScript HTML page, which needs no
 *                account but may refuse automated requests at times.
 *   web_fetch  — downloads a page and returns its readable text.
 *
 * It lives under `tools/` (not directly in `.pi/extensions/`), so pi does not
 * auto-load it into the main session: the subagent extension passes it to a
 * child with `-e` only when an agent's `tools:` allowlist names one of them.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"

// Identify honestly as an automated client rather than imitating a browser.
const USER_AGENT = "pi-learn-web-tools/0.1 (research subagent)"
const TIMEOUT_MS = 30_000
const DEFAULT_FETCH_CHARS = 40_000
const MAX_FETCH_CHARS = 200_000
const MAX_DOWNLOAD_BYTES = 5_000_000

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  copy: "©",
  times: "×",
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1].toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

/** Reduce an HTML document to readable plain text. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|head|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|ul|ol|tr|table|blockquote|pre)\s*>/gi, "\n")
    .replace(/<h[1-6]\b[^>]*>/gi, "\n\n")
    .replace(/<\/(td|th)\s*>/gi, " | ")
    .replace(/<[^>]+>/g, "")
  return decodeEntities(text)
    .replace(/\r/g, "")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** DuckDuckGo wraps result links in a redirect; unwrap to the real URL. */
function unwrapDuckDuckGoUrl(href: string): string {
  const absolute = href.startsWith("//") ? `https:${href}` : href
  try {
    const target = new URL(absolute).searchParams.get("uddg")
    return target || absolute
  } catch {
    return absolute
  }
}

export function parseDuckDuckGoResults(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = []
  const linkPattern = /<a\b[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g
  const snippetPattern = /<a\b[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g
  const snippets = [...html.matchAll(snippetPattern)].map((m) => ({ index: m.index ?? 0, text: htmlToText(m[1]) }))
  const links = [...html.matchAll(linkPattern)]
  for (let i = 0; i < links.length && results.length < limit; i++) {
    const link = links[i]
    const start = link.index ?? 0
    const end = links[i + 1]?.index ?? html.length
    const url = unwrapDuckDuckGoUrl(decodeEntities(link[1]))
    if (/^https?:\/\/duckduckgo\.com\/y\.js/.test(url)) continue // sponsored result
    const snippet = snippets.find((s) => s.index > start && s.index < end)
    results.push({ title: htmlToText(link[2]), url, snippet: snippet?.text ?? "" })
  }
  return results
}

async function download(
  url: string,
  signal: AbortSignal | undefined,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ response: Response; body: string }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
      ...init.headers,
    },
    body: init.body,
    redirect: "follow",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const declared = Number(response.headers.get("content-length") ?? 0)
  if (declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(`The response is too large (${declared} bytes; the limit is ${MAX_DOWNLOAD_BYTES}).`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  return { response, body: new TextDecoder("utf-8").decode(bytes.subarray(0, MAX_DOWNLOAD_BYTES)) }
}

const clean = (value: unknown): string => htmlToText(String(value ?? ""))

/** Brave Search API — https://api.search.brave.com (key in BRAVE_API_KEY). */
async function searchBrave(query: string, limit: number, key: string, signal?: AbortSignal): Promise<SearchResult[]> {
  const { response, body } = await download(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`,
    signal,
    { headers: { Accept: "application/json", "X-Subscription-Token": key } },
  )
  if (!response.ok) throw new Error(`web_search: Brave Search returned HTTP ${response.status}.`)
  const items = (JSON.parse(body)?.web?.results ?? []) as Array<Record<string, unknown>>
  return items.slice(0, limit).map((r) => ({ title: clean(r.title), url: String(r.url ?? ""), snippet: clean(r.description) }))
}

/** Tavily Search API — https://tavily.com (key in TAVILY_API_KEY). */
async function searchTavily(query: string, limit: number, key: string, signal?: AbortSignal): Promise<SearchResult[]> {
  const { response, body } = await download("https://api.tavily.com/search", signal, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, max_results: limit }),
  })
  if (!response.ok) throw new Error(`web_search: Tavily returned HTTP ${response.status}.`)
  const items = (JSON.parse(body)?.results ?? []) as Array<Record<string, unknown>>
  return items.slice(0, limit).map((r) => ({ title: clean(r.title), url: String(r.url ?? ""), snippet: clean(r.content) }))
}

const NO_KEY_HINT =
  "The keyless search fallback (DuckDuckGo) refused this automated request. Tell the user that reliable search " +
  "needs BRAVE_API_KEY or TAVILY_API_KEY set in the environment. Meanwhile, use web_fetch on URLs you already know " +
  "(official documentation, Wikipedia, standards)."

/** DuckDuckGo's no-JavaScript HTML page: no key needed, best effort only. */
async function searchDuckDuckGo(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const { response, body } = await download(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, signal)
  const results = response.ok ? parseDuckDuckGoResults(body, limit) : []
  if (results.length === 0 && (!response.ok || response.status === 202 || /anomaly|captcha|challenge/i.test(body))) {
    throw new Error(NO_KEY_HINT)
  }
  return results
}

export default function webToolsExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web and return result titles, URLs and snippets. " +
      "Snippets are short: use web_fetch on the most promising URLs to read the full page.",
    parameters: Type.Object({
      query: Type.String({ description: "The search query." }),
      max_results: Type.Optional(Type.Number({ description: "How many results to return (1-20, default 8)." })),
    }),
    async execute(_id, params, signal) {
      const query = String(params.query ?? "").trim()
      if (!query) throw new Error("web_search requires a non-empty `query`.")
      const limit = Math.min(20, Math.max(1, Math.round(Number(params.max_results) || 8)))
      const brave = process.env.BRAVE_API_KEY
      const tavily = process.env.TAVILY_API_KEY
      const results = brave
        ? await searchBrave(query, limit, brave, signal)
        : tavily
          ? await searchTavily(query, limit, tavily, signal)
          : await searchDuckDuckGo(query, limit, signal)
      if (results.length === 0) {
        return {
          content: [{ type: "text", text: `No results for "${query}". Try different wording.` }],
          details: { query, count: 0 },
        }
      }
      const text = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join("\n\n")
      return { content: [{ type: "text", text }], details: { query, count: results.length } }
    },
  })

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Download a web page and return its readable text (HTML is stripped). " +
      "Long pages are truncated; pass `start` to continue reading from a character offset.",
    parameters: Type.Object({
      url: Type.String({ description: "The http(s) URL to fetch." }),
      max_chars: Type.Optional(
        Type.Number({ description: `Maximum characters to return (default ${DEFAULT_FETCH_CHARS}).` }),
      ),
      start: Type.Optional(Type.Number({ description: "Character offset to start from, to page through a long document." })),
    }),
    async execute(_id, params, signal) {
      let url: URL
      try {
        url = new URL(String(params.url ?? "").trim())
      } catch {
        throw new Error("web_fetch: `url` is not a valid URL.")
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("web_fetch: only http and https URLs are supported.")
      }
      const { response, body } = await download(url.href, signal)
      if (!response.ok) throw new Error(`web_fetch: ${url.href} returned HTTP ${response.status}.`)

      const contentType = response.headers.get("content-type") ?? ""
      if (/^(image|audio|video)\/|application\/(pdf|zip|octet-stream)/i.test(contentType)) {
        throw new Error(`web_fetch: ${url.href} is ${contentType}, not a text page.`)
      }
      const isHtml = /html/i.test(contentType) || /^\s*<(!doctype|html)\b/i.test(body)
      const title = isHtml ? htmlToText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] ?? "") : ""
      const full = isHtml ? htmlToText(body) : body.trim()

      const start = Math.max(0, Math.round(Number(params.start) || 0))
      const max = Math.min(MAX_FETCH_CHARS, Math.max(500, Math.round(Number(params.max_chars) || DEFAULT_FETCH_CHARS)))
      const slice = full.slice(start, start + max)
      const end = start + slice.length
      const more =
        end < full.length
          ? `\n\n[Truncated: showing characters ${start}-${end} of ${full.length}. Call web_fetch again with start=${end} to continue.]`
          : ""
      const header = `URL: ${response.url || url.href}${title ? `\nTitle: ${title}` : ""}\n\n`
      return {
        content: [{ type: "text", text: header + (slice || "(the page has no readable text)") + more }],
        details: { url: response.url || url.href, length: full.length, truncated: end < full.length },
      }
    },
  })
}
