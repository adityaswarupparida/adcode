// The model seam: adapters normalize a backend into one event stream.

import type { Message } from "@adcode/protocol"
import type { ToolSchema } from "./tool"

export type ProviderErrorKind = "context_exceeded" | "connection" | "malformed" | "unknown"

export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "done"; stop_reason: "end_turn" | "tool_use" }
  | { type: "error"; kind: ProviderErrorKind; message: string }

export type ProviderRequest = {
  messages: Message[]
  tools: ToolSchema[]
}

/**
 * A model backend, normalized to one event stream so the loop stays
 * backend-agnostic. Parsing a backend's tool calls — including a model that
 * emits a call as plain text — belongs in the adapter, not the loop.
 */
export type ModelProvider = {
  name: string
  supports_tools: boolean
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>
}
