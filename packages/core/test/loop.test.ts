// Loop invariants: on a tool call, an interrupt mid-tool, or a context-exceeded
// error, every tool_use ends paired, the session replays to a valid state, and
// nothing throws past the loop.

import { test, expect } from "bun:test"
import { z } from "zod"
import type { EngineEvent, TurnResult, Message } from "@adcode/protocol"
import { isToolResult, isToolUse } from "@adcode/protocol"
import { run, type LoopDeps } from "../src/loop"
import { createPermissionEngine } from "../src/permission"
import type { ModelProvider, ProviderEvent } from "../src/provider"
import { createFakeProvider } from "../src/providers/fake"
import { replayMessages } from "../src/store"
import { createMemoryStore } from "../src/stores/memory"
import { createFileState } from "../src/file-state"
import { defineTool, type Tool } from "../src/tool"

// An always-allow gate so tests exercise the loop, not the prompt.
const allowAll = createPermissionEngine(
  () => "ask",
  async () => "allow",
)

const echoTool = defineTool({
  name: "echo",
  description: "echo",
  input: z.object({ text: z.string().optional() }),
  read_only: false,
  concurrency_safe: true,
  async run(input) {
    return { output: input.text ?? "", is_error: false }
  },
})

// A tool that blocks until aborted — lets a test interrupt mid-execution.
function blockingTool(started: { resolve(): void }): Tool {
  return defineTool({
    name: "block",
    description: "blocks until aborted",
    input: z.object({}),
    read_only: false,
    concurrency_safe: false,
    run(_input, ctx) {
      started.resolve()
      return new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => resolve({ output: "aborted", is_error: true }), { once: true })
      })
    },
  })
}

function makeDeps(turns: ProviderEvent[][], tools: Tool[], store = createMemoryStore()): LoopDeps {
  return {
    provider: createFakeProvider(turns),
    store,
    permission: allowAll,
    tools,
    cwd: process.cwd(),
    files: createFileState(),
  }
}

async function drive(turns: ProviderEvent[][], tools: Tool[], signal: AbortSignal) {
  const store = createMemoryStore()
  const deps = makeDeps(turns, tools, store)
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })
  const events: EngineEvent[] = []
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }]

  const generator = run({ session_id, messages, deps, signal })
  let step = await generator.next()
  while (!step.done) {
    events.push(step.value)
    step = await generator.next()
  }
  const result: TurnResult = step.value
  const stored = replayMessages(await store.read_events(session_id))
  return { events, result, stored }
}

// The core invariant, asserted directly against the replayed conversation.
function everyToolUseIsPaired(messages: Message[]) {
  const use_ids = messages.flatMap((m) => m.content.filter(isToolUse)).map((b) => b.id)
  const result_ids = new Set(messages.flatMap((m) => m.content.filter(isToolResult)).map((b) => b.tool_use_id))
  return use_ids.every((id) => result_ids.has(id)) && use_ids.length === result_ids.size
}

test("a thinking block is kept where it streamed and sent back on the next request", async () => {
  const turns: ProviderEvent[][] = [
    [
      { type: "thinking_block", block: { type: "thinking", text: "plan", signature: "sig-1" } },
      { type: "text", text: "Echoing" },
      { type: "tool_call", id: "t1", name: "echo", input: { text: "hi" } },
      { type: "done", stop_reason: "tool_use" },
    ],
    [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
  ]
  const requests: Message[][] = []
  const recording: ModelProvider = {
    name: "recording",
    supports_tools: true,
    async *stream(request) {
      requests.push(request.messages)
      yield* turns.shift() ?? []
    },
  }
  const store = createMemoryStore()
  const deps = { ...makeDeps([], [echoTool], store), provider: recording }
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })
  const generator = run({ session_id, messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], deps, signal: new AbortController().signal })
  while (!(await generator.next()).done) {}

  const assistant = replayMessages(await store.read_events(session_id)).find((message) => message.role === "assistant")
  expect(assistant?.content.map((block) => block.type)).toEqual(["thinking", "text", "tool_use"])
  const replayed = requests[1]!.find((message) => message.role === "assistant")
  expect(replayed?.content[0]).toEqual({ type: "thinking", text: "plan", signature: "sig-1" })
})

test("concurrency-safe tools in one turn run in parallel", async () => {
  // Each probe only resolves once both have started, so the turn completes only
  // if they ran concurrently; sequential execution would leave the first waiting.
  let started = 0
  const bothStarted = Promise.withResolvers<void>()
  const probe = defineTool({
    name: "probe",
    description: "probe",
    input: z.object({}),
    read_only: true,
    concurrency_safe: true,
    async run() {
      started += 1
      if (started === 2) bothStarted.resolve()
      const paired = await Promise.race([bothStarted.promise.then(() => true), Bun.sleep(1000).then(() => false)])
      return { output: paired ? "parallel" : "alone", is_error: !paired }
    },
  })
  const turns: ProviderEvent[][] = [
    [
      { type: "tool_call", id: "a", name: "probe", input: {} },
      { type: "tool_call", id: "b", name: "probe", input: {} },
      { type: "done", stop_reason: "tool_use" },
    ],
    [{ type: "text", text: "ok" }, { type: "done", stop_reason: "end_turn" }],
  ]
  const { stored } = await drive(turns, [probe], new AbortController().signal)

  const outputs = stored.flatMap((message) => message.content).filter(isToolResult).map((block) => block.output)
  expect(outputs).toEqual(["parallel", "parallel"])
})

test("a tool call runs and its result is paired and persisted", async () => {
  const turns: ProviderEvent[][] = [
    [{ type: "tool_call", id: "t1", name: "echo", input: { text: "hi" } }, { type: "done", stop_reason: "tool_use" }],
    [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
  ]
  const { result, stored } = await drive(turns, [echoTool], new AbortController().signal)

  expect(result.reason).toBe("completed")
  expect(everyToolUseIsPaired(stored)).toBe(true)
  expect(stored.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "done" }] })
})

test("interrupt mid-tool still pairs the tool_use and replays valid", async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const turns: ProviderEvent[][] = [
    [{ type: "tool_call", id: "t1", name: "block", input: {} }, { type: "done", stop_reason: "tool_use" }],
  ]

  started.promise.then(() => controller.abort())
  const { result, stored } = await drive(turns, [blockingTool(started)], controller.signal)

  expect(result.reason).toBe("aborted")
  expect(everyToolUseIsPaired(stored)).toBe(true)
})

test("context_exceeded compacts once and retries to completion", async () => {
  const turns: ProviderEvent[][] = [
    [{ type: "error", kind: "context_exceeded", message: "too long" }],
    [{ type: "text", text: "recovered" }, { type: "done", stop_reason: "end_turn" }],
  ]
  const messages: Message[] = [
    { role: "system", content: [{ type: "text", text: "sys" }] },
    { role: "user", content: [{ type: "text", text: "old" }] },
  ]
  const store = createMemoryStore()
  const deps: LoopDeps = { provider: createFakeProvider(turns), store, permission: allowAll, tools: [echoTool], cwd: process.cwd(), files: createFileState() }
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })

  const generator = run({ session_id, messages, deps, signal: new AbortController().signal })
  const notices: string[] = []
  let step = await generator.next()
  while (!step.done) {
    if (step.value.type === "notice") notices.push(step.value.text)
    step = await generator.next()
  }

  expect(step.value.reason).toBe("completed")
  expect(notices.some((n) => n.includes("compacted"))).toBe(true)
})

test("context_exceeded twice fails cleanly without throwing", async () => {
  const turns: ProviderEvent[][] = [
    [{ type: "error", kind: "context_exceeded", message: "too long" }],
    [{ type: "error", kind: "context_exceeded", message: "still too long" }],
  ]
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "old" }] }]
  const store = createMemoryStore()
  const deps: LoopDeps = { provider: createFakeProvider(turns), store, permission: allowAll, tools: [echoTool], cwd: process.cwd(), files: createFileState() }
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })

  const generator = run({ session_id, messages, deps, signal: new AbortController().signal })
  let step = await generator.next()
  while (!step.done) step = await generator.next()

  expect(step.value.reason).toBe("error")
  expect(step.value.error).toBe("context_exceeded")
})

test("a denied tool still produces a paired error result", async () => {
  const denyAll = createPermissionEngine(
    () => "ask",
    async () => "deny",
  )
  const turns: ProviderEvent[][] = [
    [{ type: "tool_call", id: "t1", name: "echo", input: { text: "hi" } }, { type: "done", stop_reason: "tool_use" }],
    [{ type: "text", text: "ok" }, { type: "done", stop_reason: "end_turn" }],
  ]
  const store = createMemoryStore()
  const deps: LoopDeps = { provider: createFakeProvider(turns), store, permission: denyAll, tools: [echoTool], cwd: process.cwd(), files: createFileState() }
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })

  const generator = run({ session_id, messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], deps, signal: new AbortController().signal })
  let step = await generator.next()
  while (!step.done) step = await generator.next()

  const stored = replayMessages(await store.read_events(session_id))
  expect(everyToolUseIsPaired(stored)).toBe(true)
  const denied = stored.flatMap((m) => m.content).filter(isToolResult)[0]
  expect(denied?.is_error).toBe(true)
  expect(denied?.output).toContain("denied")
})

test("max_turns caps a tool-calling loop that never ends", async () => {
  // Every turn calls a tool, so the loop only stops on the cap.
  const looping: ProviderEvent[][] = Array.from({ length: 10 }, () => [
    { type: "tool_call", id: crypto.randomUUID(), name: "echo", input: { text: "x" } } as ProviderEvent,
    { type: "done", stop_reason: "tool_use" } as ProviderEvent,
  ])
  const store = createMemoryStore()
  const deps: LoopDeps = { provider: createFakeProvider(looping), store, permission: allowAll, tools: [echoTool], cwd: process.cwd(), files: createFileState() }
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })

  const generator = run({ session_id, messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], deps, signal: new AbortController().signal, max_turns: 3 })
  let step = await generator.next()
  while (!step.done) step = await generator.next()

  expect(step.value.reason).toBe("max_turns")
})

test("at the step limit the model is asked for an answer, and only its text is kept", async () => {
  const turns: ProviderEvent[][] = [
    [{ type: "tool_call", id: "1", name: "echo", input: { text: "x" } }, { type: "done", stop_reason: "tool_use" }],
    [{ type: "text", text: "Here is what I found." }, { type: "tool_call", id: "2", name: "echo", input: {} }, { type: "done", stop_reason: "tool_use" }],
  ]
  const store = createMemoryStore()
  const deps = makeDeps(turns, [echoTool], store)
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })
  const events: EngineEvent[] = []
  const generator = run({ session_id, messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], deps, signal: new AbortController().signal, max_turns: 1 })
  let step = await generator.next()
  for (; !step.done; step = await generator.next()) events.push(step.value)

  expect(step.value.reason).toBe("max_turns")
  expect(events.some((event) => event.type === "notice" && event.text.includes("1-step limit"))).toBe(true)
  const stored = replayMessages(await store.read_events(session_id))
  expect(stored.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "Here is what I found." }] })
  const uses = stored.flatMap((message) => message.content.filter(isToolUse))
  const results = stored.flatMap((message) => message.content.filter(isToolResult))
  expect(uses.map((use) => use.id)).toEqual(results.map((result) => result.tool_use_id))
})

// Plays a scripted turn per request and records every request it was sent.
function recordingProvider(turns: ProviderEvent[][], context_size?: number) {
  const fake = createFakeProvider(turns, { context_size })
  const requests: Message[][] = []
  const provider: ModelProvider = {
    ...fake,
    stream(request, signal) {
      requests.push(request.messages)
      return fake.stream(request, signal)
    },
  }
  return { provider, requests }
}

async function runTurns(provider: ModelProvider, tools: Tool[], max_turns?: number) {
  const store = createMemoryStore()
  const deps: LoopDeps = { provider, store, permission: allowAll, tools, cwd: process.cwd(), files: createFileState() }
  const session_id = await store.create_session({ title: "test", cwd: deps.cwd })
  const events: EngineEvent[] = []
  const generator = run({ session_id, messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], deps, signal: new AbortController().signal, max_turns })
  let step = await generator.next()
  for (; !step.done; step = await generator.next()) events.push(step.value)
  return { events, result: step.value, stored: replayMessages(await store.read_events(session_id)) }
}

const echoCall = (text: string): ProviderEvent[] => [
  { type: "tool_call", id: crypto.randomUUID(), name: "echo", input: { text } },
  { type: "done", stop_reason: "tool_use" },
]
const answer = (text: string): ProviderEvent[] => [{ type: "text", text }, { type: "done", stop_reason: "end_turn" }]

test("with no max_turns a long task runs to completion", async () => {
  const turns = [...Array.from({ length: 40 }, (_, index) => echoCall(`step ${index}`)), answer("all done")]
  const { result, stored } = await runTurns(createFakeProvider(turns), [echoTool])
  expect(result.reason).toBe("completed")
  expect(stored.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "all done" }] })
})

test("repeating the same call is nudged, then stopped with an answer", async () => {
  const turns = [...Array.from({ length: 5 }, () => echoCall("same")), answer("what I have")]
  const { events, result, stored } = await runTurns(createFakeProvider(turns), [echoTool])
  const notices = events.flatMap((event) => (event.type === "notice" ? [event.text] : []))
  expect(notices.some((notice) => notice.includes("try something else"))).toBe(true)
  expect(result.reason).toBe("stuck")
  expect(stored.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "what I have" }] })
  expect(everyToolUseIsPaired(stored)).toBe(true)
})

test("old tool output is kept whole while the context has room", async () => {
  const big = "x".repeat(5_000)
  const turns = [...Array.from({ length: 12 }, (_, index) => echoCall(`${index}${big}`)), answer("done")]
  const { provider, requests } = recordingProvider(turns, 1_000_000)
  await runTurns(provider, [echoTool])
  const outputs = requests.at(-1)!.flatMap((message) => message.content.filter(isToolResult)).map((block) => block.output)
  expect(outputs).toHaveLength(12)
  expect(outputs.some((output) => output.includes("[stubbed]"))).toBe(false)
})
