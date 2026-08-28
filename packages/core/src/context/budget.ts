// The token budget derived from a model's usable window. Caps are absolute (a
// recent-work horizon is set by task locality, not window size), but clamp to a
// fraction of the trigger on small windows so the floor always stays under it.

// Absolute ceilings, reached on large windows (≥ ~256K).
const MAX_RECENT_KEPT = 32_768 // most recent turns kept word-for-word at compaction
const MAX_SUMMARY = 14_336 // most the summary may occupy
const MAX_TOOL_OUTPUT = 32_768 // largest single tool output allowed into context
const MAX_COMPACTION_ROOM = 6_144 // room to run the compaction call itself
const MAX_MARGIN = 4_096 // token-estimate error + system prompt + next ask

export type Budget = {
  window: number // usable window in tokens (after fixed overhead)
  trigger: number // compact once the working context reaches this
  floor: number // expected size right after a compaction (recent_cap + summary_cap)
  recent_cap: number // tokens of the most recent turns kept word-for-word
  summary_cap: number // tokens the summary may occupy
  max_tool_output: number // largest single tool output allowed into context
}

// The reserve above the trigger absorbs one worst-case turn and scales with the
// window, so even a small window keeps the floor under the trigger.
export function computeBudget(window: number): Budget {
  const max_tool_output = clamp(Math.round(window * 0.25), 1_024, MAX_TOOL_OUTPUT)
  const compaction_room = clamp(Math.round(window * 0.05), 512, MAX_COMPACTION_ROOM)
  const margin = clamp(Math.round(window * 0.02), 256, MAX_MARGIN)
  const trigger = window - (max_tool_output + compaction_room + margin)

  const recent_cap = clamp(Math.round(trigger * 0.3), 512, MAX_RECENT_KEPT)
  const summary_cap = clamp(Math.round(trigger * 0.15), 256, MAX_SUMMARY)

  return { window, trigger, floor: recent_cap + summary_cap, recent_cap, summary_cap, max_tool_output }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}
