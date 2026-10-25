// The OpenAI-compatible adapter: fragmented tool-call arguments are accumulated, and
// our messages map to OpenAI's shape (tool results become their own `tool` messages).

import { test, expect, afterEach } from "bun:test"
import type { Message } from "@adcode/protocol"
import type { ProviderEvent } from "../src/provider"
import { createOpenAIProvider } from "../src/providers/openai"

const signal = new AbortController().signal
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function stubFetch(sse: string): { body: () => Record<string, unknown> } {
  let sent: Record<string, unknown> = {}
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body)
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch
  return { body: () => sent }
}

async function collect(messages: Message[]): Promise<ProviderEvent[]> {
  const provider = createOpenAIProvider({ model: "gpt-test", api_key: "test-key" })
  const events: ProviderEvent[] = []
  for await (const event of provider.stream({ messages, tools: [] }, signal)) events.push(event)
  return events
}

// Play back one response per call, so a test can script a failure then a success.
function stubFetchSequence(steps: (() => Response | Error)[]) {
  let index = 0
  globalThis.fetch = (async () => {
    const step = steps[Math.min(index++, steps.length - 1)]!()
    if (step instanceof Error) throw step
    return step
  }) as unknown as typeof fetch
}

const OK_STREAM = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'

const user: Message = { role: "user", content: [{ type: "text", text: "find the bug" }] }

test("a text and reasoning stream becomes text and thinking events", async () => {
  stubFetch(
    'data: {"choices":[{"delta":{"reasoning":"let me look"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"here"}}]}\n\n' +
      "data: [DONE]\n\n",
  )
  const events = await collect([user])
  expect(events.find((event) => event.type === "thinking")).toEqual({ type: "thinking", text: "let me look" })
  expect(events.find((event) => event.type === "text")).toEqual({ type: "text", text: "here" })
  expect(events.at(-1)).toEqual({ type: "done", stop_reason: "end_turn" })
})

test("tool-call argument fragments are accumulated into one parsed call", async () => {
  stubFetch(
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"grep","arguments":"{\\"pattern"}}]}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\":\\"x\\"}"}}]}}]}\n\n' +
      "data: [DONE]\n\n",
  )
  const events = await collect([user])

  expect(events.find((event) => event.type === "tool_call")).toEqual({
    type: "tool_call",
    id: "call_a",
    name: "grep",
    input: { pattern: "x" },
  })
  expect(events.at(-1)).toEqual({ type: "done", stop_reason: "tool_use" })
})

test("max_tokens is sent only when configured", async () => {
  const bare = stubFetch("data: [DONE]\n\n")
  await collect([user])
  expect(bare.body().max_tokens).toBeUndefined()

  const capped = stubFetch("data: [DONE]\n\n")
  const provider = createOpenAIProvider({ model: "m", api_key: "test-key", max_tokens: 4096 })
  for await (const _event of provider.stream({ messages: [user], tools: [] }, signal));
  expect(capped.body().max_tokens).toBe(4096)
})

test("a 429 is retried and then succeeds", async () => {
  stubFetchSequence([
    () => new Response("rate limited", { status: 429, headers: { "retry-after": "0" } }),
    () => new Response(OK_STREAM, { status: 200 }),
  ])
  const events = await collect([user])
  expect(events.find((event) => event.type === "text")).toEqual({ type: "text", text: "ok" })
})

test("an error's reason is surfaced whether nested in `error` or top-level in `detail`", async () => {
  const fail = (body: unknown) => () => new Response(JSON.stringify(body), { status: 404 })

  stubFetchSequence([fail({ error: { message: "model not found" } })])
  expect((await collect([user])).at(-1)).toMatchObject({ type: "error", message: "404: model not found" })

  // NVIDIA's shape.
  stubFetchSequence([fail({ status: 404, title: "Not Found", detail: "Function 'abc': Not found for account 'xyz'" })])
  expect((await collect([user])).at(-1)).toMatchObject({ message: "404: Function 'abc': Not found for account 'xyz'" })
})

test("a persistent 429 surfaces an error after retries", async () => {
  stubFetchSequence([() => new Response("rate limited", { status: 429, headers: { "retry-after": "0" } })])
  const events = await collect([user])
  expect(events.at(-1)?.type).toBe("error")
})

test("messages map to OpenAI shape: tool results become tool messages", async () => {
  const stub = stubFetch("data: [DONE]\n\n")
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "fix it" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "read", input: { path: "f.ts" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", output: "1→const x = 1", is_error: false }] },
  ]
  await collect(history)

  const sent = stub.body().messages as Record<string, unknown>[]
  expect(sent[1]).toEqual({
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_a", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "f.ts" }) } }],
  })
  expect(sent[2]).toEqual({ role: "tool", tool_call_id: "call_a", content: "1→const x = 1" })
})

test("the final usage frame reports token counts with cached tokens split out", async () => {
  const sent = stubFetch(
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":60}}}\n\n' +
      "data: [DONE]\n\n",
  )
  const events = await collect([user])
  expect(sent.body().stream_options).toEqual({ include_usage: true })
  expect(events).toContainEqual({
    type: "usage",
    usage: { input_tokens: 40, output_tokens: 7, cache_read_tokens: 60, cache_write_tokens: 0 },
  })
})

test("a 5xx without Retry-After waits the backoff before retrying instead of retrying at once", async () => {
  const sent: number[] = []
  globalThis.fetch = (async () => {
    sent.push(Date.now())
    if (sent.length === 1) return new Response("busy", { status: 500 })
    return new Response(OK_STREAM, { status: 200, headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch
  const events = await collect([user])
  expect(events).toContainEqual({ type: "text", text: "ok" })
  expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(900)
})

async function collectWith(config: { stall_timeout_ms: number }): Promise<ProviderEvent[]> {
  const provider = createOpenAIProvider({ model: "gpt-test", api_key: "test-key", ...config })
  const events: ProviderEvent[] = []
  for await (const event of provider.stream({ messages: [user], tools: [] }, signal)) events.push(event)
  return events
}

test("a request that gets no reply is cancelled after the stall timeout and retried", async () => {
  let calls = 0
  globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) => {
    calls += 1
    // The first request hangs until it is aborted; the retry answers.
    if (calls === 1) {
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))
    }
    return Promise.resolve(new Response(OK_STREAM, { status: 200, headers: { "content-type": "text/event-stream" } }))
  }) as unknown as typeof fetch
  const events = await collectWith({ stall_timeout_ms: 50 })
  expect(calls).toBe(2)
  expect(events).toContainEqual({ type: "text", text: "ok" })
})

test("a reply that stops mid-stream ends with a clear error instead of hanging", async () => {
  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // One frame, then silence: the stream never closes on its own.
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch
  const events = await collectWith({ stall_timeout_ms: 50 })
  expect(events).toEqual([
    { type: "text", text: "partial" },
    { type: "error", kind: "connection", message: "the model stopped responding for 0.05s mid-reply" },
  ])
})
