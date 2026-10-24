// Rough token estimate: ~4 characters per token. Good enough to drive the
// compaction trigger; the budget's margin absorbs the error.

import type { ContentBlock, Message } from "@adcode/protocol"

const CHARS_PER_TOKEN = 4

export function estimateTokens(messages: Message[]): number {
  let chars = 0
  for (const message of messages) {
    for (const block of message.content) chars += blockChars(block)
  }
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

function blockChars(block: ContentBlock): number {
  if (block.type === "text") return block.text.length
  if (block.type === "tool_use") return block.name.length + JSON.stringify(block.input).length
  if (block.type === "thinking") return block.text.length + block.signature.length
  if (block.type === "redacted_thinking") return block.data.length
  return block.output.length
}
