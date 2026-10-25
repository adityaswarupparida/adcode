// Context-management unit tests: the budget scales without inverting the floor,
// compaction folds old turns while keeping recent ones and never orphans a tool
// result, hygiene caps and stubs, and a compaction boundary replays whole.

import { test, expect } from "bun:test"
import type { EngineEvent, Message } from "@adcode/protocol"
import { z } from "zod"
import { run, computeContextBudget, contextBudget } from "../src/loop"
import { defineTool } from "../src/tool"
import type { ModelProvider, ProviderEvent } from "../src/provider"
import { createPermissionEngine } from "../src/permission"
import { createMemoryStore } from "../src/stores/memory"
import { createFileState } from "../src/file-state"
import { computeBudget, type Budget } from "../src/context/budget"
import { estimateTokens } from "../src/context/tokens"
import { capToolOutput, stubStaleResults } from "../src/context/hygiene"
import { compact } from "../src/context/compact"
import { replayContext, COMPACTION_EVENT, type CompactionPayload } from "../src/context/persistence"
import type { Summary } from "../src/context/summary"
import { createFakeProvider } from "../src/providers/fake"
import type { StoredEvent } from "../src/store"

const signal = new AbortController().signal
const text = (role: Message["role"], body: string): Message => ({ role, content: [{ type: "text", text: body }] })

test("budget keeps the floor under the trigger at both large and small windows", () => {
  for (const window of [262_144, 131_072, 32_768, 8_192]) {
    const budget = computeBudget(window)
    expect(budget.floor).toBeLessThan(budget.trigger)
    expect(budget.trigger).toBeLessThan(window)
    expect(budget.max_tool_output).toBeLessThanOrEqual(window)
  }
})

test("budget uses absolute caps on a large window", () => {
  const budget = computeBudget(262_144)
  expect(budget.recent_cap).toBe(32_768)
  expect(budget.summary_cap).toBe(14_336)
})

test("compact folds old turns, keeps recent ones, and carries pinned + body", async () => {
  const budget: Budget = { window: 1_000, trigger: 500, floor: 80, recent_cap: 30, summary_cap: 50, max_tool_output: 200 }
  const messages = [
    text("user", "a".repeat(80)),
    text("assistant", "b".repeat(80)),
    text("user", "c".repeat(80)),
    text("assistant", "d".repeat(40)),
  ]
  const provider = createFakeProvider([[{ type: "text", text: "DECISIONS: did the thing" }, { type: "done", stop_reason: "end_turn" }]])

  const result = await compact(provider, null, messages, budget, "the task", signal)

  expect(result).not.toBeNull()
  expect(result!.summary.pinned).toBe("the task")
  expect(result!.summary.body).toContain("DECISIONS")
  expect(result!.messages.length).toBeLessThan(messages.length)
})

test("compact never leaves the kept tail starting with an orphan tool_result", async () => {
  const budget: Budget = { window: 1_000, trigger: 500, floor: 80, recent_cap: 30, summary_cap: 50, max_tool_output: 200 }
  const messages: Message[] = [
    text("user", "x".repeat(120)),
    { role: "assistant", content: [{ type: "tool_use", id: "1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "1", output: "y".repeat(120), is_error: false }] },
    text("assistant", "z".repeat(40)),
  ]
  const provider = createFakeProvider([[{ type: "text", text: "STATE: mid" }, { type: "done", stop_reason: "end_turn" }]])

  const result = await compact(provider, null, messages, budget, "task", signal)

  const first = result!.messages[0]
  const orphan = first?.role === "user" && first.content.some((block) => block.type === "tool_result")
  expect(orphan).toBe(false)
})

test("compact is a no-op when everything fits in recent_cap", async () => {
  const budget: Budget = { window: 1_000, trigger: 500, floor: 80, recent_cap: 10_000, summary_cap: 50, max_tool_output: 200 }
  const provider = createFakeProvider([])
  const result = await compact(provider, null, [text("user", "small")], budget, "task", signal)
  expect(result).toBeNull()
})

test("capToolOutput truncates oversized output and keeps small output whole", () => {
  expect(capToolOutput("short", 100)).toBe("short")
  const big = "n".repeat(10_000)
  const capped = capToolOutput(big, 100)
  expect(capped.length).toBeLessThan(big.length)
  expect(capped).toContain("elided")
})

test("stubStaleResults stubs old large tool bodies but not recent ones", () => {
  const result = (id: string, size: number): Message => ({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, output: "o".repeat(size), is_error: false }],
  })
  const messages = [result("1", 5_000), text("assistant", "work"), result("2", 5_000)]
  const stubbed = stubStaleResults(messages, 1, 2_000)

  const oldBody = (stubbed[0]!.content[0] as { output: string }).output
  const recentBody = (stubbed[2]!.content[0] as { output: string }).output
  expect(oldBody).toContain("[stubbed]")
  expect(recentBody).not.toContain("[stubbed]")
})

test("replayContext rebuilds [summary + kept] plus turns after the boundary", () => {
  const summary: Summary = { pinned: "task", body: "STATE: mid" }
  const kept = [text("user", "kept turn")]
  const payload: CompactionPayload = { summary, kept }
  const event = (seq: number, type: string, p: unknown): StoredEvent => ({ session_id: "s", seq, type, payload: p, created_at: seq })
  const events: StoredEvent[] = [
    event(1, "message", text("user", "old and folded")),
    event(2, COMPACTION_EVENT, payload),
    event(3, "message", text("assistant", "after boundary")),
  ]

  const replayed = replayContext(events)

  expect(replayed.summary).toEqual(summary)
  expect(replayed.messages.map((message) => (message.content[0] as { text: string }).text)).toEqual([
    "kept turn",
    "after boundary",
  ])
})

test("replayContext returns the whole history when there is no boundary", () => {
  const event = (seq: number, m: Message): StoredEvent => ({ session_id: "s", seq, type: "message", payload: m, created_at: seq })
  const replayed = replayContext([event(1, text("user", "one")), event(2, text("assistant", "two"))])
  expect(replayed.summary).toBeNull()
  expect(replayed.messages.length).toBe(2)
  expect(estimateTokens(replayed.messages)).toBeGreaterThan(0)
})

test("run compacts past the trigger, emits a notice, and persists a boundary", async () => {
  const store = createMemoryStore()
  const session_id = await store.create_session({ title: "t", cwd: process.cwd() })
  const provider = createFakeProvider(
    [
      [{ type: "text", text: "DECISIONS: folded the old work" }, { type: "done", stop_reason: "end_turn" }],
      [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
    ],
    { context_size: 5_000 },
  )
  const allowAll = createPermissionEngine(() => "ask", async () => "allow")
  const deps = { provider, store, permission: allowAll, tools: [], cwd: process.cwd(), files: createFileState() }
  const filler = Array.from({ length: 14 }, (_, index) => text(index % 2 === 0 ? "user" : "assistant", "w".repeat(700)))

  const events: EngineEvent[] = []
  const generator = run({ session_id, messages: filler, deps, signal: new AbortController().signal })
  for (let step = await generator.next(); !step.done; step = await generator.next()) events.push(step.value)

  const notices = events.filter((event) => event.type === "notice").map((event) => (event as { text: string }).text)
  expect(notices.some((notice) => notice.includes("compacted") && notice.includes("tokens"))).toBe(true)

  const turn_end = events.find((event) => event.type === "turn_end") as { duration_ms: number; tokens: number } | undefined
  expect(turn_end?.duration_ms).toBeGreaterThanOrEqual(0)
  expect(turn_end?.tokens).toBeGreaterThan(0)

  const stored = await store.read_events(session_id)
  expect(stored.some((event) => event.type === COMPACTION_EVENT)).toBe(true)
  expect(replayContext(stored).summary?.body).toContain("DECISIONS")
})

test("standing instructions come off the usable window", () => {
  const without = computeContextBudget(32_768, [], "")
  const withInstructions = computeContextBudget(32_768, [], "x".repeat(8_000))
  expect(withInstructions!.trigger).toBeLessThan(without!.trigger)
})

test("the repo map is counted against the usable window", () => {
  const provider = createFakeProvider([], { context_size: 32_768 })
  const bare = contextBudget({ provider, tools: [] })
  const grounded = contextBudget({ provider, tools: [], repo_map: "x".repeat(8_000) })
  expect(grounded!.trigger).toBeLessThan(bare!.trigger)
})

test("run leads with the system prompt, then standing instructions", async () => {
  let captured: Message[] = []
  const provider: ModelProvider = {
    name: "capture",
    supports_tools: true,
    async *stream(request) {
      captured = request.messages
      yield { type: "text", text: "ok" }
      yield { type: "done", stop_reason: "end_turn" }
    },
  }
  const store = createMemoryStore()
  const session_id = await store.create_session({ title: "t", cwd: process.cwd() })
  const allowAll = createPermissionEngine(() => "ask", async () => "allow")
  const deps = {
    provider,
    store,
    permission: allowAll,
    tools: [],
    cwd: process.cwd(),
    files: createFileState(),
    instructions: "ALWAYS run tests",
  }

  const generator = run({ session_id, messages: [text("user", "hi")], deps, signal: new AbortController().signal })
  for (let step = await generator.next(); !step.done; step = await generator.next());

  const systemText = captured
    .filter((message) => message.role === "system")
    .map((message) => (message.content[0] as { text: string }).text)
  expect(systemText[0]).toContain("You are Ade")
  expect(systemText[0]).toContain("Working directory:")
  expect(systemText.some((body) => body.includes("ALWAYS run tests"))).toBe(true)
})

// A tool that succeeds without touching the filesystem, so a scripted turn can
// exercise the loop's change/verify tracking. "edit" claims to edit files.
const okTool = (name: string) =>
  defineTool({
    name,
    description: name,
    input: z.object({ command: z.string().optional() }),
    read_only: true,
    concurrency_safe: false,
    edits_files: name === "edit",
    async run() {
      return { output: "ok", is_error: false }
    },
  })

async function noticesFrom(tools: ReturnType<typeof okTool>[], turns: ProviderEvent[][]): Promise<string[]> {
  const store = createMemoryStore()
  const session_id = await store.create_session({ title: "t", cwd: process.cwd() })
  const allowAll = createPermissionEngine(() => "allow", async () => "allow")
  const deps = { provider: createFakeProvider(turns), store, permission: allowAll, tools, cwd: process.cwd(), files: createFileState() }
  const events: EngineEvent[] = []
  const generator = run({ session_id, messages: [text("user", "go")], deps, signal: new AbortController().signal })
  for (let step = await generator.next(); !step.done; step = await generator.next()) events.push(step.value)
  return events.filter((event) => event.type === "notice").map((event) => (event as { text: string }).text)
}

test("a completed turn that changed code without verifying is flagged", async () => {
  const notices = await noticesFrom(
    [okTool("edit")],
    [
      [{ type: "tool_call", id: "1", name: "edit", input: {} }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
    ],
  )
  expect(notices.some((notice) => notice.includes("no test or build"))).toBe(true)
})

test("a change followed by a test run is not flagged", async () => {
  const notices = await noticesFrom(
    [okTool("edit"), okTool("bash")],
    [
      [{ type: "tool_call", id: "1", name: "edit", input: {} }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "tool_call", id: "2", name: "bash", input: { command: "bun test" } }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
    ],
  )
  expect(notices.some((notice) => notice.includes("no test or build"))).toBe(false)
})

test("an empty response nudges the model to continue instead of ending silently", async () => {
  const notices = await noticesFrom(
    [],
    [
      [{ type: "done", stop_reason: "end_turn" }],
      [{ type: "text", text: "here is the answer" }, { type: "done", stop_reason: "end_turn" }],
    ],
  )
  expect(notices.some((notice) => notice.includes("continue"))).toBe(true)
})

test("a change left unverified nudges the model to run the tests", async () => {
  const notices = await noticesFrom(
    [okTool("edit"), okTool("bash")],
    [
      [{ type: "tool_call", id: "1", name: "edit", input: {} }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
      [{ type: "tool_call", id: "2", name: "bash", input: { command: "bun test" } }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "verified" }, { type: "done", stop_reason: "end_turn" }],
    ],
  )
  expect(notices.some((notice) => notice.includes("run the tests"))).toBe(true)
})

test("a model that keeps stalling is nudged only up to the cap, then the turn ends", async () => {
  const store = createMemoryStore()
  const session_id = await store.create_session({ title: "t", cwd: process.cwd() })
  // The fake provider returns an empty response on every call.
  const provider = createFakeProvider([])
  const allowAll = createPermissionEngine(() => "allow", async () => "allow")
  const deps = { provider, store, permission: allowAll, tools: [], cwd: process.cwd(), files: createFileState() }

  const events: EngineEvent[] = []
  const generator = run({ session_id, messages: [text("user", "go")], deps, signal: new AbortController().signal })
  for (let step = await generator.next(); !step.done; step = await generator.next()) events.push(step.value)

  const nudges = events.filter((event) => event.type === "notice" && (event as { text: string }).text.includes("continue"))
  expect(nudges.length).toBe(3)
  expect(events.some((event) => event.type === "turn_end")).toBe(true)
})

test("run surfaces thinking as an event but keeps it out of the message", async () => {
  const provider: ModelProvider = {
    name: "think",
    supports_tools: true,
    async *stream() {
      yield { type: "thinking", text: "let me plan" }
      yield { type: "text", text: "answer" }
      yield { type: "done", stop_reason: "end_turn" }
    },
  }
  const store = createMemoryStore()
  const session_id = await store.create_session({ title: "t", cwd: process.cwd() })
  const allowAll = createPermissionEngine(() => "ask", async () => "allow")
  const deps = { provider, store, permission: allowAll, tools: [], cwd: process.cwd(), files: createFileState() }

  const events: EngineEvent[] = []
  const generator = run({ session_id, messages: [text("user", "hi")], deps, signal: new AbortController().signal })
  for (let step = await generator.next(); !step.done; step = await generator.next()) events.push(step.value)

  expect(events.some((event) => event.type === "thinking")).toBe(true)
  const assistant = replayContext(await store.read_events(session_id))
    .messages.filter((message) => message.role === "assistant")
    .flatMap((message) => message.content)
    .map((block) => (block as { text?: string }).text ?? "")
    .join("")
  expect(assistant).toContain("answer")
  expect(assistant).not.toContain("let me plan")
})
