// The Anthropic adapter, over the native Messages API. Claude's thinking blocks are
// signed and must be sent back unchanged, so each finished block is emitted in
// stream order for the loop to keep.

import Anthropic from "@anthropic-ai/sdk"
import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaRawContentBlockStartEvent,
  BetaTextBlockParam,
  BetaTool,
} from "@anthropic-ai/sdk/resources/beta/messages/messages"
import type { ContentBlock, Message } from "@adcode/protocol"
import type { ModelProvider, PreflightResult, ProviderErrorKind, ProviderEvent, ProviderRequest } from "../provider"

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export type Effort = (typeof EFFORTS)[number]

export type AnthropicConfig = {
  model: string
  // Read from the environment, never stored in config, so no key lands on disk.
  api_key: string | undefined
  context_size?: number
  max_tokens?: number
  // Unset uses the model's own default, which varies: Opus 5.5 and Haiku 5.5
  // default to medium, most others to high.
  effort?: Effort
}

// Current models accept 1M tokens, but a smaller window compacts sooner and keeps
// every request cheaper. Raise it per model in models.json.
export const ANTHROPIC_DEFAULT_CONTEXT_SIZE = 200_000

// High is safe: streaming avoids request timeouts, and only generated tokens are billed.
const DEFAULT_MAX_TOKENS = 64_000

// The SDK does the retrying (429, 529, 5xx, dropped connections).
const MAX_RETRIES = 2

// The harness edits earlier history — stale tool output is stubbed and older turns
// are compacted — which breaks the signature on any later thinking block. This
// beta lets a request drop those blocks instead of failing with a 400.
const BLOCK_BINDING_BETA = "thinking-binding-controls-2026-08-01"

export function createAnthropicProvider(config: AnthropicConfig): ModelProvider {
  const client = config.api_key ? new Anthropic({ apiKey: config.api_key, maxRetries: MAX_RETRIES }) : undefined
  return {
    name: `anthropic:${config.model}`,
    supports_tools: true,
    context_size: config.context_size ?? ANTHROPIC_DEFAULT_CONTEXT_SIZE,

    async preflight() {
      if (!client) return { ok: false, message: "the API key is not set" }
      return checkModel(client, config.model)
    },

    async *stream(request, signal) {
      if (!client) {
        yield { type: "error", kind: "unknown", message: "the API key is not set" }
        return
      }
      try {
        yield* streamMessage(client, buildParams(config, request), signal)
      } catch (error) {
        // An interrupt aborts the request; the loop sees the signal and ends the turn.
        if (signal.aborted) return
        yield { type: "error", kind: errorKind(error), message: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

function buildParams(config: AnthropicConfig, request: ProviderRequest): BetaMessageStreamParams {
  const { system, messages } = toAnthropicMessages(request.messages)
  return {
    model: config.model,
    max_tokens: config.max_tokens ?? DEFAULT_MAX_TOKENS,
    betas: [BLOCK_BINDING_BETA],
    system,
    messages,
    ...(request.tools.length > 0 ? { tools: toAnthropicTools(request.tools) } : {}),
    // Summarized so the reasoning shows while it streams; the default returns it empty.
    thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    ...(config.effort ? { output_config: { effort: config.effort } } : {}),
    // Caches through the newest message, so the next request in the tool loop
    // re-reads it at a fraction of the input price.
    cache_control: { type: "ephemeral" },
  }
}

// Blocks stream one at a time (start, deltas, stop). Thinking blocks and tool calls
// are emitted whole at their stop, so the loop stores them in the order they came.
async function* streamMessage(
  client: Anthropic,
  params: BetaMessageStreamParams,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const stream = client.beta.messages.stream(params, { signal })
  let open: OpenBlock | undefined
  let tool_call_count = 0

  for await (const event of stream) {
    if (event.type === "content_block_start") {
      open = openBlock(event.content_block)
      if (event.content_block.type === "text" && event.content_block.text) {
        yield { type: "text", text: event.content_block.text }
      }
      continue
    }
    if (event.type === "content_block_delta") {
      const delta = event.delta
      if (delta.type === "text_delta") yield { type: "text", text: delta.text }
      if (delta.type === "thinking_delta" && open?.type === "thinking") {
        open.text += delta.thinking
        yield { type: "thinking", text: delta.thinking }
      }
      if (delta.type === "signature_delta" && open?.type === "thinking") open.signature = delta.signature
      if (delta.type === "input_json_delta" && open?.type === "tool_use") open.json += delta.partial_json
      continue
    }
    if (event.type === "content_block_stop" && open) {
      if (open.type === "thinking") {
        yield { type: "thinking_block", block: { type: "thinking", text: open.text, signature: open.signature } }
      }
      if (open.type === "redacted_thinking") {
        yield { type: "thinking_block", block: { type: "redacted_thinking", data: open.data } }
      }
      if (open.type === "tool_use") {
        tool_call_count += 1
        yield { type: "tool_call", id: open.id, name: open.name, input: parseInput(open.json) }
      }
      open = undefined
    }
  }

  const message = await stream.finalMessage()
  yield {
    type: "usage",
    usage: {
      input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens,
      cache_read_tokens: message.usage.cache_read_input_tokens ?? 0,
      cache_write_tokens: message.usage.cache_creation_input_tokens ?? 0,
    },
  }
  if (message.stop_reason === "refusal") {
    const category = message.stop_details?.category
    yield { type: "error", kind: "unknown", message: `Claude declined to continue${category ? ` (${category})` : ""}` }
    return
  }
  if (message.stop_reason === "model_context_window_exceeded") {
    yield { type: "error", kind: "context_exceeded", message: "the conversation no longer fits the model's window" }
    return
  }
  // A tool call cut off by the output cap has incomplete input; running it would
  // act on half an instruction.
  if (message.stop_reason === "max_tokens" && tool_call_count > 0) {
    yield { type: "error", kind: "malformed", message: "the response hit max_tokens mid tool call — raise max_tokens for this model" }
    return
  }
  yield { type: "done", stop_reason: tool_call_count > 0 ? "tool_use" : "end_turn" }
}

// Text deltas pass straight through, so only blocks assembled from deltas are tracked.
type OpenBlock =
  | { type: "thinking"; text: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; json: string }

function openBlock(block: BetaRawContentBlockStartEvent["content_block"]): OpenBlock | undefined {
  if (block.type === "thinking") return { type: "thinking", text: block.thinking, signature: block.signature }
  if (block.type === "redacted_thinking") return { type: "redacted_thinking", data: block.data }
  if (block.type === "tool_use") return { type: "tool_use", id: block.id, name: block.name, json: "" }
  return undefined
}

// Tool input streams as JSON fragments; a malformed one becomes empty input rather
// than failing the turn, so the tool's own validation reports the problem.
function parseInput(json: string): Record<string, unknown> {
  if (!json) return {}
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

// System messages are hoisted into `system`. A cache breakpoint on its last block
// keeps tools + system cached even after later history is edited.
function toAnthropicMessages(messages: Message[]): { system: BetaTextBlockParam[]; messages: BetaMessageParam[] } {
  const system: BetaTextBlockParam[] = []
  const out: BetaMessageParam[] = []
  for (const message of messages) {
    if (message.role === "system") {
      for (const block of message.content) if (block.type === "text" && block.text) system.push({ type: "text", text: block.text })
      continue
    }
    const content = message.content.flatMap(toAnthropicBlock)
    // The API rejects an empty message; a blank turn carries nothing to send.
    if (content.length > 0) out.push({ role: message.role, content })
  }
  const last = system.at(-1)
  if (last) last.cache_control = { type: "ephemeral" }
  return { system, messages: out }
}

function toAnthropicBlock(block: ContentBlock): BetaContentBlockParam[] {
  switch (block.type) {
    case "text":
      return block.text ? [{ type: "text", text: block.text }] : []
    case "thinking":
      return [{ type: "thinking", thinking: block.text, signature: block.signature }]
    case "redacted_thinking":
      return [{ type: "redacted_thinking", data: block.data }]
    case "tool_use":
      return [{ type: "tool_use", id: block.id, name: block.name, input: block.input }]
    case "tool_result":
      return [{ type: "tool_result", tool_use_id: block.tool_use_id, content: block.output, is_error: block.is_error }]
  }
}

function toAnthropicTools(tools: ProviderRequest["tools"]): BetaTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema as BetaTool["input_schema"],
  }))
}

// Verify the key and the model id before the first turn, so a bad key or a typo in
// models.json fails at the door rather than mid-conversation.
async function checkModel(client: Anthropic, model: string): Promise<PreflightResult> {
  try {
    await client.models.retrieve(model)
    return { ok: true }
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) return { ok: false, message: "the API rejected the key (401)" }
    if (error instanceof Anthropic.NotFoundError) return { ok: false, message: `no model '${model}' on this API key` }
    if (error instanceof Anthropic.APIConnectionError) return { ok: false, message: "cannot reach the Anthropic API" }
    return { ok: true }
  }
}

function errorKind(error: unknown): ProviderErrorKind {
  if (error instanceof Anthropic.APIConnectionError) return "connection"
  if (error instanceof Anthropic.BadRequestError && /prompt is too long/i.test(error.message)) return "context_exceeded"
  if (error instanceof Anthropic.APIError && typeof error.status === "number" && error.status >= 500) return "connection"
  return "unknown"
}
