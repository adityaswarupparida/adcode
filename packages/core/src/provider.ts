// The model seam: adapters normalize a backend into one event stream.

import type { Message, RedactedThinkingBlock, ThinkingBlock, Usage } from "@adcode/protocol"
import type { ToolSchema } from "./tool"

export type ProviderErrorKind = "context_exceeded" | "connection" | "malformed" | "unknown"

// `thinking` streams reasoning for display. A backend that needs reasoning sent
// back also emits each finished `thinking_block` in stream order, so the loop
// stores it where it appeared.
export type ProviderEvent =
  | { type: "thinking"; text: string }
  | { type: "thinking_block"; block: ThinkingBlock | RedactedThinkingBlock }
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "usage"; usage: Usage }
  | { type: "done"; stop_reason: "end_turn" | "tool_use" }
  | { type: "error"; kind: ProviderErrorKind; message: string }

export type ProviderRequest = {
  messages: Message[]
  tools: ToolSchema[]
}

export type PreflightResult = { ok: true } | { ok: false; message: string }

/**
 * A model backend. Parsing its tool calls (even ones emitted as plain text) belongs
 * in the adapter, not the loop; `preflight` lets a bad model fail before the first turn.
 */
export type ModelProvider = {
  name: string
  supports_tools: boolean
  // The engine sizes its context budget against this; unset turns compaction off.
  context_size?: number
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>
  preflight?(): Promise<PreflightResult>
}
