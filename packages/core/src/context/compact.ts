// Fixed-floor compaction: keep the most recent turns verbatim, fold older ones
// into the summary, drop the rest. The summary is separate state — the caller
// prepends it when building a request.

import type { Message } from "@adcode/protocol"
import { isToolResult } from "@adcode/protocol"
import type { ModelProvider } from "../provider"
import type { Budget } from "./budget"
import { estimateTokens } from "./tokens"
import { regenerateBody, type Summary } from "./summary"

export type Compaction = { summary: Summary; messages: Message[] }

// Returns the new summary plus the kept recent turns, or null when nothing is old
// enough to drop. `pinned` is re-attached by code, never left to the model.
export async function compact(
  provider: ModelProvider,
  previous: Summary | null,
  messages: Message[],
  budget: Budget,
  pinned: string,
  signal: AbortSignal,
): Promise<Compaction | null> {
  const cut = cutPoint(messages, budget.recent_cap)
  if (cut === 0) return null

  const old_turns = messages.slice(0, cut)
  const kept = messages.slice(cut)
  const body = await regenerateBody(provider, previous?.body ?? "", old_turns, budget.summary_cap, signal)
  return { summary: { pinned, body }, messages: kept }
}

// The index where the kept recent tail begins: the largest suffix whose tokens
// stay under recent_cap, snapped forward past any leading tool_result so the tail
// never starts with a result whose tool_use fell into the old turns (which would
// break pairing).
function cutPoint(messages: Message[], recent_cap: number): number {
  let tokens = 0
  let cut = messages.length
  while (cut > 0) {
    const next = estimateTokens([messages[cut - 1]!])
    if (cut < messages.length && tokens + next > recent_cap) break
    tokens += next
    cut -= 1
  }
  while (cut < messages.length && startsWithToolResult(messages[cut]!)) cut += 1
  return cut
}

function startsWithToolResult(message: Message): boolean {
  return message.role === "user" && message.content.some(isToolResult)
}
