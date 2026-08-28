// Compaction writes a boundary event with the summary and the kept recent turns,
// so resume needs no re-summarization: rebuild from the latest boundary plus the
// turns logged after it. The raw history stays in the log.

import type { Message } from "@adcode/protocol"
import type { StoredEvent } from "../store"
import type { Summary } from "./summary"

export const COMPACTION_EVENT = "compaction"

export type CompactionPayload = { summary: Summary; kept: Message[] }

export type ReplayedContext = { summary: Summary | null; messages: Message[] }

// Rebuild the working context: the latest boundary's [summary + kept] plus every
// message logged after it. With no boundary, it's the whole message history.
export function replayContext(events: StoredEvent[]): ReplayedContext {
  let boundary = -1
  let summary: Summary | null = null
  let kept: Message[] = []
  for (const event of events) {
    if (event.type !== COMPACTION_EVENT) continue
    const payload = event.payload as CompactionPayload
    boundary = event.seq
    summary = payload.summary
    kept = payload.kept
  }
  const after = events
    .filter((event) => event.type === "message" && event.seq > boundary)
    .map((event) => event.payload as Message)
  return { summary, messages: [...kept, ...after] }
}
