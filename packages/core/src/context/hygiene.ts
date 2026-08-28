// Per-turn hygiene: keep junk out of context so it grows slowly. Capping tool
// output at ingestion is the biggest lever — most growth is tool output whose
// bulk is re-readable from disk. Stubbing old bodies sheds what's already stale.

import type { Message } from "@adcode/protocol"
import { isToolResult } from "@adcode/protocol"

const STUB_TAG = "[stubbed]"

// Truncate a single oversized tool output to head + tail with an elision marker,
// so one big result can't blow the budget. The full output stays on disk.
export function capToolOutput(output: string, max_tool_output: number): string {
  const limit = max_tool_output * 4
  if (output.length <= limit) return output
  const head = output.slice(0, Math.floor(limit * 0.7))
  const tail = output.slice(-Math.floor(limit * 0.15))
  const elided = output.length - head.length - tail.length
  return `${head}\n…(${elided} chars elided — re-read for the rest)…\n${tail}`
}

// Replace the body of large tool results older than the recent window with a
// one-line stub, keeping the pair intact. The agent re-reads from disk if it
// needs the content again.
export function stubStaleResults(messages: Message[], keep_recent: number, min_chars = 2_000): Message[] {
  const cutoff = messages.length - keep_recent
  if (cutoff <= 0) return messages
  return messages.map((message, index) => {
    if (index >= cutoff || message.role !== "user") return message
    let changed = false
    const content = message.content.map((block) => {
      if (isToolResult(block) && !block.output.startsWith(STUB_TAG) && block.output.length >= min_chars) {
        changed = true
        return { ...block, output: `${STUB_TAG} ${block.output.length} chars — re-read if needed` }
      }
      return block
    })
    return changed ? { ...message, content } : message
  })
}
