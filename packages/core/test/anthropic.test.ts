// The Anthropic adapter: Messages-API stream events become ProviderEvents, with
// thinking blocks emitted whole and in order so they can be sent back; our
// messages map to the API's shape, system hoisted and thinking returned unchanged.

import { test, expect, afterEach } from "bun:test"
import type { Message } from "@adcode/protocol"
import type { ProviderEvent, ProviderRequest } from "../src/provider"
import { createAnthropicProvider, type AnthropicConfig } from "../src/providers/anthropic"

const signal = new AbortController().signal
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

type Sent = { url: string; headers: Headers; body: Record<string, unknown> }

// Answer every request with `respond`, recording what was sent. The SDK reads
// fetch when the client is built, so stub before creating the provider.
function stubFetch(respond: () => Response): { last: () => Sent } {
  let last: Sent | undefined
  globalThis.fetch = (async (url: string, init: { headers: ConstructorParameters<typeof Headers>[0]; body?: string }) => {
    last = { url: String(url), headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : {} }
    return respond()
  }) as unknown as typeof fetch
  return { last: () => last! }
}

function sse(events: Record<string, unknown>[]): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function response(content: Record<string, unknown>[], stop_reason: string, stop_details: unknown = null): Response {
  return sse([
    {
      type: "message_start",
      message: {
        id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [],
        stop_reason: null, stop_sequence: null, stop_details: null, usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    ...content,
    { type: "message_delta", delta: { stop_reason, stop_sequence: null, stop_details }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ])
}

const textBlock = (index: number, text: string) => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index },
]

const toolBlock = (index: number, id: string, name: string, fragments: string[]) => [
  { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
  ...fragments.map((partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })),
  { type: "content_block_stop", index },
]

function provider(overrides: Partial<AnthropicConfig> = {}) {
  return createAnthropicProvider({ model: "claude-test", api_key: "test-key", ...overrides })
}

async function collect(request: ProviderRequest, config: Partial<AnthropicConfig> = {}): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = []
  for await (const event of provider(config).stream(request, signal)) events.push(event)
  return events
}

const user: Message = { role: "user", content: [{ type: "text", text: "find the bug" }] }

test("a stream becomes thinking, a signed thinking block, text, and a parsed tool call, in order", async () => {
  stubFetch(() =>
    response(
      [
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "let me " } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "look" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
        { type: "content_block_stop", index: 0 },
        ...textBlock(1, "Reading the file"),
        ...toolBlock(2, "toolu_1", "read", ['{"path":', '"a.ts"}']),
      ],
      "tool_use",
    ),
  )
  const events = await collect({ messages: [user], tools: [] })
  expect(events).toEqual([
    { type: "thinking", text: "let me " },
    { type: "thinking", text: "look" },
    { type: "thinking_block", block: { type: "thinking", text: "let me look", signature: "sig-1" } },
    { type: "text", text: "Reading the file" },
    { type: "tool_call", id: "toolu_1", name: "read", input: { path: "a.ts" } },
    { type: "done", stop_reason: "tool_use" },
  ])
})

test("messages map to the Messages API: system hoisted and cached, thinking sent back unchanged", async () => {
  const sent = stubFetch(() => response(textBlock(0, "ok"), "end_turn"))
  await collect({
    messages: [
      { role: "system", content: [{ type: "text", text: "be helpful" }] },
      { role: "system", content: [{ type: "text", text: "repo map" }] },
      user,
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "plan", signature: "sig-1" },
          { type: "text", text: "Reading" },
          { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.ts" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", output: "contents", is_error: false }] },
      // A blank turn has nothing to send, and the API rejects empty messages.
      { role: "assistant", content: [] },
    ],
    tools: [{ name: "read", description: "read a file", input_schema: { type: "object" } }],
  })

  const { body, headers } = sent.last()
  expect(body.system).toEqual([
    { type: "text", text: "be helpful" },
    { type: "text", text: "repo map", cache_control: { type: "ephemeral" } },
  ])
  expect(body.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "find the bug" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", signature: "sig-1" },
        { type: "text", text: "Reading" },
        { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.ts" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "contents", is_error: false }] },
  ])
  expect(body.tools).toEqual([{ name: "read", description: "read a file", input_schema: { type: "object" } }])
  expect(body.cache_control).toEqual({ type: "ephemeral" })
  expect(body.thinking).toEqual({
    type: "adaptive",
    display: "summarized",
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  })
  expect(headers.get("anthropic-beta")).toContain("thinking-binding-controls-2026-08-01")
})

test("effort is sent only when configured", async () => {
  const sent = stubFetch(() => response(textBlock(0, "ok"), "end_turn"))
  await collect({ messages: [user], tools: [] })
  expect(sent.last().body.output_config).toBeUndefined()

  await collect({ messages: [user], tools: [] }, { effort: "high" })
  expect(sent.last().body.output_config).toEqual({ effort: "high" })
})

test("a refusal ends the stream with an error naming its category", async () => {
  stubFetch(() => response(textBlock(0, "I"), "refusal", { type: "refusal", category: "cyber", explanation: "x" }))
  const events = await collect({ messages: [user], tools: [] })
  expect(events.at(-1)).toEqual({ type: "error", kind: "unknown", message: "Claude declined to continue (cyber)" })
})

test("a tool call cut off by max_tokens is an error, not a call to run", async () => {
  stubFetch(() => response(toolBlock(0, "toolu_1", "write", ['{"path":"a.ts","content":"hal']), "max_tokens"))
  const events = await collect({ messages: [user], tools: [] })
  expect(events.at(-1)?.type).toBe("error")
  expect(events.at(-1)).toMatchObject({ kind: "malformed" })
})

test("a server error that persists through retries surfaces as a connection error", async () => {
  let calls = 0
  stubFetch(() => {
    calls += 1
    // A 1ms retry-after keeps the SDK's backoff out of the test's runtime (it
    // ignores zero and falls back to its default delay).
    return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }), {
      status: 500,
      headers: { "content-type": "application/json", "retry-after-ms": "1" },
    })
  })
  const events = await collect({ messages: [user], tools: [] })
  expect(calls).toBe(3)
  expect(events.at(-1)).toMatchObject({ type: "error", kind: "connection" })
})

test("preflight reports a missing key, a rejected key, and an unknown model", async () => {
  expect(await createAnthropicProvider({ model: "claude-test", api_key: undefined }).preflight!()).toEqual({
    ok: false,
    message: "the API key is not set",
  })

  const error = (status: number, type: string) => () =>
    new Response(JSON.stringify({ type: "error", error: { type, message: type } }), {
      status,
      headers: { "content-type": "application/json" },
    })

  stubFetch(error(401, "authentication_error"))
  expect(await provider().preflight!()).toEqual({ ok: false, message: "the API rejected the key (401)" })

  stubFetch(error(404, "not_found_error"))
  expect(await provider().preflight!()).toEqual({ ok: false, message: "no model 'claude-test' on this API key" })
})
