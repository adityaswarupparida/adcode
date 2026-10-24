// The conversation model: messages and content blocks.
// tool_use and tool_result are blocks, so the loop can keep them paired.

export type TextBlock = { type: "text"; text: string }

export type ToolUseBlock = {
  type: "tool_use"
  id: string
  name: string
  input: Record<string, unknown>
}

export type ToolResultBlock = {
  type: "tool_result"
  tool_use_id: string
  output: string
  is_error: boolean
}

// A model's reasoning, kept because some backends require it back: the signature
// is opaque, and the block must return unchanged on every later request.
export type ThinkingBlock = { type: "thinking"; text: string; signature: string }

// Reasoning the backend returns encrypted. `data` is opaque and goes back as-is.
export type RedactedThinkingBlock = { type: "redacted_thinking"; data: string }

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ThinkingBlock | RedactedThinkingBlock

export type Message = {
  role: "system" | "user" | "assistant"
  content: ContentBlock[]
}

export function isToolUse(block: ContentBlock): block is ToolUseBlock {
  return block.type === "tool_use"
}

export function isToolResult(block: ContentBlock): block is ToolResultBlock {
  return block.type === "tool_result"
}
