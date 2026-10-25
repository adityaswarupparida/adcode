import { z } from "zod"
import type { Message } from "@adcode/protocol"
import { isToolResult, isToolUse } from "@adcode/protocol"
import type { ModelProvider, PreflightResult, ProviderEvent, ProviderRequest } from "../provider"

export type OllamaConfig = {
  model: string
  host?: string
  keep_alive?: string
  // Ollama runs num_ctx at ~4K by default regardless of the model's trained
  // window, so the real window is only as large as this asks.
  context_size?: number
}

// A conservative local default — fits a small model in typical RAM. Raised per
// model in models.json to trade RAM for headroom.
export const DEFAULT_CONTEXT_SIZE = 32768

// keep_alive keeps the model resident between turns so we don't eat a cold
// reload each message — the local-model equivalent of a warm cache.
export function createOllamaProvider(config: OllamaConfig): ModelProvider {
  const host = config.host ?? "http://127.0.0.1:11434"
  const context_size = config.context_size ?? DEFAULT_CONTEXT_SIZE
  return {
    name: `ollama:${config.model}`,
    supports_tools: true,
    context_size,

    async preflight() {
      return checkModelPulled(host, config.model)
    },

    async *stream(request, signal) {
      const response = await fetch(`${host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: config.model,
          messages: toOllamaMessages(request.messages),
          tools: toOllamaTools(request.tools),
          stream: true,
          keep_alive: config.keep_alive ?? "5m",
          options: { num_ctx: context_size },
        }),
        signal,
      }).catch((error) => error as Error)

      if (response instanceof Error) {
        yield connectionError(response)
        return
      }
      if (!response.ok || !response.body) {
        yield { type: "error", kind: "unknown", message: await describeError(response) }
        return
      }

      yield* parseStream(response.body, signal)
    },
  }
}

// Newline-delimited JSON; the final object has done: true.
async function* parseStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  const decoder = new TextDecoder()
  let buffer = ""
  let call_index = 0

  for await (const chunk of body) {
    if (signal.aborted) return
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const frame = parseFrame(trimmed)
      if (!frame) {
        yield { type: "error", kind: "malformed", message: "unparseable ollama frame" }
        return
      }

      const thinking = frame.message?.thinking
      if (thinking) yield { type: "thinking", text: thinking }

      const text = frame.message?.content
      if (text) yield { type: "text", text }

      for (const call of frame.message?.tool_calls ?? []) {
        call_index += 1
        yield {
          type: "tool_call",
          id: `call_${call_index}`,
          name: call.function.name,
          input: call.function.arguments ?? {},
        }
      }

      if (frame.done) {
        // Ollama counts only the prompt tokens it evaluated, so a reused prefix is left out.
        yield {
          type: "usage",
          usage: { input_tokens: frame.prompt_eval_count ?? 0, output_tokens: frame.eval_count ?? 0, cache_read_tokens: 0, cache_write_tokens: 0 },
        }
        yield { type: "done", stop_reason: call_index > 0 ? "tool_use" : "end_turn" }
        return
      }
    }
  }
}

type OllamaFrame = {
  message?: {
    content?: string
    thinking?: string
    tool_calls?: { function: { name: string; arguments?: Record<string, unknown> } }[]
  }
  done?: boolean
  prompt_eval_count?: number
  eval_count?: number
}

function parseFrame(line: string): OllamaFrame | undefined {
  try {
    return JSON.parse(line) as OllamaFrame
  } catch {
    return undefined
  }
}

function toOllamaMessages(messages: Message[]) {
  return messages.map((message) => {
    const text = message.content
      .map((block) => (block.type === "text" ? block.text : isToolResult(block) ? block.output : ""))
      .join("")
    const tool_calls = message.content.filter(isToolUse).map((block) => ({
      function: { name: block.name, arguments: block.input },
    }))
    return {
      role: message.role,
      content: text,
      ...(tool_calls.length > 0 ? { tool_calls } : {}),
    }
  })
}

function toOllamaTools(tools: ProviderRequest["tools"]) {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  }))
}

const TagsResponse = z.object({ models: z.array(z.object({ name: z.string() })) })

// An unreachable server fails; an unparseable tag list passes, letting the turn
// surface any real error.
async function checkModelPulled(host: string, model: string): Promise<PreflightResult> {
  const response = await fetch(`${host}/api/tags`).catch((error) => error as Error)
  if (response instanceof Error) return { ok: false, message: `cannot reach ollama at ${host}` }

  const tags = TagsResponse.safeParse(await response.json().catch(() => undefined))
  if (!tags.success) return { ok: true }

  const names = tags.data.models.map((entry) => entry.name)
  if (names.some((name) => name === model || name.startsWith(`${model}:`))) return { ok: true }

  const pulled = [...new Set(names.map((name) => name.split(":")[0] ?? name))].join(", ")
  return { ok: false, message: `model '${model}' not found. pulled: ${pulled || "none"}` }
}

function connectionError(error: Error): ProviderEvent {
  return { type: "error", kind: "connection", message: `cannot reach ollama: ${error.message}` }
}

// Surface Ollama's own error text (e.g. "model 'x' not found, try pulling it")
// instead of a bare status code.
async function describeError(response: Response): Promise<string> {
  const body = await response.text().catch(() => "")
  const detail = ollamaErrorDetail(body)
  return detail ? `${response.status}: ${detail}` : `ollama ${response.status}`
}

function ollamaErrorDetail(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string") {
      return parsed.error
    }
  } catch {
    // body wasn't JSON; fall through
  }
  return undefined
}
