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

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock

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
