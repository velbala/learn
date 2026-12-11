# learn

[![video](assets/thumbnail.png)](https://www.youtube.com/watch?v=kzcI5F4tGiU)

My AI learning system from this video: [How I Use AI to Learn Things](https://www.youtube.com/watch?v=kzcI5F4tGiU).

This is a fork of [amosblomqvist/learn](https://github.com/amosblomqvist/learn), the personal learning system Amos Blomqvist built and shared as-is. The teaching philosophy, skills and agents are his. This fork makes the system work on **Windows** (it still works on macOS and Linux) and brings it up to date with current pi. See [What this fork changes](#what-this-fork-changes).

Built as a pi configuration: the teaching philosophy encoded in a skill, a few small extensions, and agent definitions.

## What's in it

- `skills/teach/` — the philosophy and the process
- `skills/visualize/` — adds a correct, minimal diagram to a lesson when an idea is clearer as a picture
- `extensions/ask-user-question.ts` — the agent asks you questions through a UI popup
- `extensions/quiz.ts` — graded questions with instant feedback (✓/✗, correct answer, explanation)
- `extensions/md-log.ts` — link a markdown file to the session
- `extensions/subagent/` — runs the subagents as headless child pi processes (no tmux needed), plus `web_search` / `web_fetch` tools for the researcher
- `extensions/visual-tools/` — Mermaid and SVG authoring/rendering tools for the visualization subagents
- `agents/` — `researcher`, `svg-maker`, `mermaid-maker`: the subagents the system delegates to

## Requirements

- [pi](https://github.com/earendil-works/pi) 1.9 or later: `npm install -g @earendil-works/pi-coding-agent`
- Node.js 22.19 or later (pi's own requirement)
- Chrome, Chromium or Edge, for rendering diagrams. Edge ships with Windows, so Windows needs nothing extra.
- Windows only: [Git for Windows](https://git-scm.com/download/win), which pi uses for its shell

## Install

This repo **is** a `.pi` directory. From your learning project's root, clone it and install the one dependency (the Mermaid renderer):

```bash
git clone https://github.com/velbala/learn .pi
cd .pi/extensions/visual-tools
npm install
```

The same commands work in PowerShell, Git Bash, and macOS/Linux shells. Then open pi in the project directory, log in to a model provider with `/login`, and ask it to teach you something. (Or copy the pieces you want into your existing project config.)

To read lessons rendered (math, diagrams, quizzes), open the project folder as an [Obsidian](https://obsidian.md) vault and link a note to the session with `/md-log lesson.md`.

## Subagents

The teacher delegates fact-checking to `researcher` and diagrams to `mermaid-maker` / `svg-maker` through a `subagent` tool. Two implementations work with this repository:

- **Bundled (`extensions/subagent/`), all platforms.** Each subagent is a headless child pi process; the tool call waits for it and returns its final message. Nothing to set up.
- **[pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents), macOS/Linux with tmux.** Upstream's choice: each subagent runs in its own tmux pane. If it is installed, the bundled extension steps aside automatically.

Each agent file names a model (`anthropic/claude-sonnet-5-5` for the makers, `openrouter/z-ai/glm-5.3` for the researcher). With the bundled extension, an agent whose model is not available in your setup runs on your session's current model instead, so one provider login is enough. The makers look at the images they render, so they need a model that accepts images.

### Web search for the researcher

`web_fetch` needs no setup. `web_search` uses the first of these that is configured:

1. `BRAVE_API_KEY` — [Brave Search API](https://brave.com/search/api/)
2. `TAVILY_API_KEY` — [Tavily](https://tavily.com)
3. No key — DuckDuckGo's HTML page. This needs no account but sometimes refuses automated requests; set one of the keys above for reliable search.

With `pi-interactive-subagents`, the researcher's `web_search` / `web_fetch` come from your own global extensions instead, as upstream assumes.

## Notes

You can run the system without subagents. The main session does the teaching. You just lose the researcher (truth verification) and the generated visuals.

The teaching skill is written for one learner (Amos). Edit the skill to fit how you learn best.

`ask-user-question` — use the copy bundled here. If your setup already has an `ask-user-question` extension, use **this** one in its place. Popups from different extensions serialize through a shared UI lock, which only works when it's the same implementation.

Set `PI_VISUAL_CHROME` to a browser executable if yours is installed somewhere unusual.

## What this fork changes

Windows support:

- **Subagents without tmux.** New `extensions/subagent/` runs agents as child pi processes. It reads the same agent files and frontmatter as `pi-interactive-subagents`.
- **Diagram rendering.** The Mermaid renderer was started through a shell shim that Windows cannot spawn; it now runs through Node directly. Browser detection covers Windows and Linux install locations and Edge, not only macOS Chrome.
- **SVG rendering.** `rsvg-convert` and ImageMagick are rarely present on Windows, so SVG now renders through the installed browser there (and as a last fallback elsewhere).
- **`PATH` handling** uses the platform's separator instead of a hard-coded `:`.

Updates for current pi (1.9):

- Imports moved from the deprecated `@mariozechner/*` packages and `@sinclair/typebox` to `@earendil-works/*` and `typebox`.
- `extensions/visual-tools/package.json` no longer depends on a path on the author's machine, so `npm install` works.
- The maker agents use `anthropic/claude-sonnet-5-5`.
- `web_search` / `web_fetch` are included; upstream's researcher relied on private extensions that are not in the repository.

Status: on Windows 11 with pi 1.9.1, the extensions load, both renderers produce correct PNGs, `web_search` / `web_fetch` return results, and the subagent tool finds the agents and launches child pi processes. The Brave and Tavily search paths and the macOS/Linux paths were not run.
