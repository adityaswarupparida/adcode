// The model seam: adapters normalize a backend into one event stream.

import type { Message, RedactedThinkingBlock, ThinkingBlock } from "@adcode/protocol"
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
  | { type: "done"; stop_reason: "end_turn" | "tool_use" }
  | { type: "error"; kind: ProviderErrorKind; message: string }

export type ProviderRequest = {
  messages: Message[]
  tools: ToolSchema[]
}

export type PreflightResult = { ok: true } | { ok: false; message: string }

/**
 * A model backend, normalized to one event stream so the loop stays
 * backend-agnostic. Parsing a backend's tool calls — including a model that
 * emits a call as plain text — belongs in the adapter, not the loop.
 *
 * `preflight` is an optional startup check: a provider that can tell whether its
 * model is usable reports it here, so a bad model fails before the first turn.
 */
export type ModelProvider = {
  name: string
  supports_tools: boolean
  // The usable context window in tokens, when the backend has a fixed one. The
  // engine sizes its context budget against this rather than guessing.
  context_size?: number
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>
  preflight?(): Promise<PreflightResult>
}
