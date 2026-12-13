/**
 * progress — shows the learner how far through the material they are.
 *
 * Studying with a tutor hides the thing a stack of lecture slides shows for
 * free: how much is left. The tutor splits the session into units (sections of
 * the notes, problems of a sheet) and reports each one as it is finished with
 * the `study_progress` tool. The count is shown in the footer in the terminal,
 * and as a progress bar with a percentage on the web study page (app/).
 *
 * The last report is stored in the session, so it survives /reload and resume.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"

interface Progress {
  done: number
  total: number
  current?: string
}

export default function progress(pi: ExtensionAPI) {
  function show(ctx: ExtensionContext, state: Progress | undefined): void {
    if (!state) {
      ctx.ui.setStatus("progress", undefined)
      return
    }
    const percent = Math.round((100 * state.done) / state.total)
    // The web page parses "N/M" and the text after the colon.
    const text = `Progress ${state.done}/${state.total} (${percent}%)` + (state.current ? `: ${state.current}` : "")
    ctx.ui.setStatus("progress", ctx.ui.theme.fg("accent", text))
  }

  pi.on("session_start", async (_event, ctx) => {
    let last: Progress | undefined
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "study-progress") last = entry.data as Progress | undefined
    }
    show(ctx, last && last.total > 0 ? last : undefined)
  })

  pi.registerTool({
    name: "study_progress",
    label: "Study Progress",
    description:
      "Show the learner how far through the session's material they are. Call it once when the plan is set, with " +
      "`total` = the number of units (sections of the notes, concepts in the plan, problems on the sheet) and `done` = 0, " +
      "then again each time a unit is finished, with the new `done`. `current` is a few words naming the unit the " +
      "learner is on now. Count a unit as done only when the learner has shown they can do it, not when it was " +
      "explained. If the plan changes, send the new `total`. The learner sees a progress bar; do not also repeat the " +
      "count in every message.",
    promptSnippet: "Report how many units of the session's material the learner has finished",
    parameters: Type.Object({
      done: Type.Number({ description: "Units finished so far (0 at the start)." }),
      total: Type.Number({ description: "Units in the whole session plan." }),
      current: Type.Optional(Type.String({ description: "A few words naming the unit in progress, e.g. 'P-values'." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const total = Math.round(Number(params.total))
      const done = Math.round(Number(params.done))
      if (!Number.isFinite(total) || total < 1 || total > 500) throw new Error("study_progress: `total` must be between 1 and 500.")
      if (!Number.isFinite(done) || done < 0 || done > total) throw new Error("study_progress: `done` must be between 0 and `total`.")
      const state: Progress = { done, total, current: String(params.current ?? "").trim().slice(0, 80) || undefined }
      pi.appendEntry("study-progress", state)
      show(ctx, state)
      return {
        content: [{ type: "text", text: `Progress shown to the learner: ${done} of ${total} done.` }],
        details: state,
      }
    },
  })
}
