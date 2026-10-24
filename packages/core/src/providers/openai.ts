// The OpenAI adapter: talks to any OpenAI-compatible chat-completions endpoint and
// normalizes its Server-Sent-Events stream into ProviderEvents. Tool-call parsing
// lives here, not the loop. It defaults to OpenAI's own API; point `host` and
// `api_key` at another compatible backend to reuse it.

import type { Message } from "@adcode/protocol"
import { isToolResult, isToolUse } from "@adcode/protocol"
import type { ModelProvider, PreflightResult, ProviderEvent, ProviderRequest } from "../provider"

export type OpenAIConfig = {
  model: string
  // The API key. Read from the environment by the registry, never stored in
  // config, so a key is never written to disk.
  api_key: string | undefined
  host?: string
  context_size?: number
  // Cap on output tokens per response. Some backends default this to the model's
  // full window, which a free tier can't afford (a 429/credit error); set it to
  // fit the budget.
  max_tokens?: number
}

const DEFAULT_HOST = "https://api.openai.com/v1"

// A safe default window, raised or lowered per model in models.json.
export const OPENAI_DEFAULT_CONTEXT_SIZE = 131_072

// How many times to retry a transient failure before surfacing it.
const MAX_RETRIES = 2

export function createOpenAIProvider(config: OpenAIConfig): ModelProvider {
  const host = config.host ?? DEFAULT_HOST
  const api_key = config.api_key
  const context_size = config.context_size ?? OPENAI_DEFAULT_CONTEXT_SIZE
  return {
    name: `openai:${config.model}`,
    supports_tools: true,
    context_size,

    async preflight() {
      return checkKey(host, api_key)
    },

    async *stream(request, signal) {
      if (!api_key) {
        yield { type: "error", kind: "unknown", message: "the API key is not set" }
        return
      }

      const headers = { "content-type": "application/json", authorization: `Bearer ${api_key}` }
      const body = JSON.stringify({
        model: config.model,
        messages: toOpenAIMessages(request.messages),
        ...(request.tools.length > 0 ? { tools: toOpenAITools(request.tools) } : {}),
        ...(config.max_tokens ? { max_tokens: config.max_tokens } : {}),
        stream: true,
      })

      // Retry a rate limit (429), a server error (5xx), or a dropped connection a
      // few times before giving up — none has streamed yet, so a retry is safe.
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) return
        const response = await fetch(`${host}/chat/completions`, { method: "POST", headers, body, signal }).catch(
          (error) => error as Error,
        )

        if (response instanceof Error) {
          if (attempt < MAX_RETRIES && !signal.aborted) {
            await sleep(backoffMs(attempt), signal)
            continue
          }
          yield { type: "error", kind: "connection", message: `cannot reach the API: ${response.message}` }
          return
        }
        if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
          response.body?.cancel()
          await sleep(retryAfterMs(response) ?? backoffMs(attempt), signal)
          continue
        }
        if (!response.ok || !response.body) {
          yield { type: "error", kind: errorKind(response.status), message: await describeError(response) }
          return
        }

        yield* parseStream(response.body, signal)
        return
      }
    },
  }
}

// The endpoint streams Server-Sent Events: `data: {json}` lines, a blank line
// between events, and a final `data: [DONE]`. A frame carries content and/or
// reasoning deltas, and tool calls whose arguments arrive as string fragments
// across frames, keyed by index — so they are accumulated and parsed once at the end.
async function* parseStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  const decoder = new TextDecoder()
  let buffer = ""
  const calls: ToolCallParts[] = []

  for await (const chunk of body) {
    if (signal.aborted) return
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith("data:")) continue
      const data = trimmed.slice("data:".length).trim()
      if (data === "[DONE]") {
        for (const event of toolCallEvents(calls)) yield event
        yield { type: "done", stop_reason: calls.length > 0 ? "tool_use" : "end_turn" }
        return
      }

      const frame = parseFrame(data)
      if (!frame) {
        yield { type: "error", kind: "malformed", message: "unparseable stream frame" }
        return
      }

      const delta = frame.choices?.[0]?.delta
      // Reasoning models put their thoughts in `reasoning`; some servers use
      // `reasoning_content`. Accept either.
      const reasoning = delta?.reasoning ?? delta?.reasoning_content
      if (reasoning) yield { type: "thinking", text: reasoning }
      if (delta?.content) yield { type: "text", text: delta.content }
      for (const call of delta?.tool_calls ?? []) accumulate(calls, call)
    }
  }

  // The stream ended without a [DONE] sentinel; emit what accumulated anyway.
  for (const event of toolCallEvents(calls)) yield event
  yield { type: "done", stop_reason: calls.length > 0 ? "tool_use" : "end_turn" }
}

type ToolCallParts = { id?: string; name?: string; arguments: string }

type ToolCallFragment = { index: number; id?: string; function?: { name?: string; arguments?: string } }

type StreamFrame = {
  choices?: {
    delta?: {
      content?: string
      reasoning?: string
      reasoning_content?: string
      tool_calls?: ToolCallFragment[]
    }
  }[]
}

// Merge one streamed tool-call fragment into the accumulator at its index: the id
// and name arrive once, the arguments as a growing string.
function accumulate(calls: ToolCallParts[], fragment: ToolCallFragment) {
  const slot = (calls[fragment.index] ??= { arguments: "" })
  if (fragment.id) slot.id = fragment.id
  if (fragment.function?.name) slot.name = fragment.function.name
  if (fragment.function?.arguments) slot.arguments += fragment.function.arguments
}

function toolCallEvents(calls: ToolCallParts[]): ProviderEvent[] {
  const events: ProviderEvent[] = []
  calls.forEach((call, index) => {
    if (!call) return
    events.push({ type: "tool_call", id: call.id ?? `call_${index + 1}`, name: call.name ?? "", input: parseArguments(call.arguments) })
  })
  return events
}

// Tool arguments are a JSON string; a malformed one becomes empty input rather
// than failing the whole turn, so a single bad call doesn't abort the loop.
function parseArguments(raw: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function parseFrame(data: string): StreamFrame | undefined {
  try {
    return JSON.parse(data) as StreamFrame
  } catch {
    return undefined
  }
}

// Map our content-block messages to OpenAI's shape. A tool result becomes its own
// `tool` message keyed by the call id; an assistant turn carries its tool calls
// alongside any text.
function toOpenAIMessages(messages: Message[]) {
  const out: Record<string, unknown>[] = []
  for (const message of messages) {
    const tool_results = message.content.filter(isToolResult)
    if (tool_results.length > 0) {
      for (const block of tool_results) out.push({ role: "tool", tool_call_id: block.tool_use_id, content: block.output })
      continue
    }

    const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
    const tool_calls = message.content.filter(isToolUse).map((block) => ({
      id: block.id,
      type: "function",
      function: { name: block.name, arguments: JSON.stringify(block.input) },
    }))
    if (message.role === "assistant" && tool_calls.length > 0) {
      out.push({ role: "assistant", content: text || null, tool_calls })
    } else {
      out.push({ role: message.role, content: text })
    }
  }
  return out
}

function toOpenAITools(tools: ProviderRequest["tools"]) {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  }))
}

// Verify the key is present and accepted before the first turn, so a missing or
// bad key fails at the door rather than mid-conversation. A reachable server that
// answers anything but 401 is treated as usable.
async function checkKey(host: string, api_key: string | undefined): Promise<PreflightResult> {
  if (!api_key) return { ok: false, message: "the API key is not set" }
  const response = await fetch(`${host}/models`, { headers: { authorization: `Bearer ${api_key}` } }).catch(
    (error) => error as Error,
  )
  if (response instanceof Error) return { ok: false, message: `cannot reach the API at ${host}` }
  if (response.status === 401) return { ok: false, message: "the API rejected the key (401)" }
  return { ok: true }
}

function errorKind(status: number): "connection" | "unknown" {
  return status >= 500 ? "connection" : "unknown"
}

// Wait `ms`, resolving early if the turn is aborted so a retry backoff can't
// outlive an interrupt.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

// Honor a Retry-After header (seconds), capped, when the server sends one.
function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"))
  return Number.isFinite(seconds) ? Math.min(seconds, 30) * 1000 : undefined
}

// Exponential backoff between retries: 1s, 2s, …, capped.
function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 8000)
}

// Surface the server's own error text instead of a bare status code.
async function describeError(response: Response): Promise<string> {
  const body = await response.text().catch(() => "")
  const detail = errorDetail(body)
  return detail ? `${response.status}: ${detail}` : `request failed (${response.status})`
}

// Compatible backends disagree on where the reason goes: OpenAI nests it in `error`,
// others put it at the top level (NVIDIA as `detail`, some as `message`).
function errorDetail(body: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object") return undefined
  const { error, detail, message } = parsed as { error?: unknown; detail?: unknown; message?: unknown }
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message
  if (typeof detail === "string") return detail
  if (typeof message === "string") return message
  return undefined
}
