// The session controller: permission asks are events answered by command, modes and
// always-allow skip the ask, interrupts and queued messages behave, and a resumed
// session carries its history.

import { test, expect } from "bun:test"
import { z } from "zod"
import type { PermissionMode, SessionEvent } from "@adcode/protocol"
import { createSessionController } from "../src/controller"
import { createFileState } from "../src/file-state"
import { DEFAULT_MODELS_CONFIG } from "../src/models"
import type { ModelProvider, ProviderEvent } from "../src/provider"
import { createFakeProvider } from "../src/providers/fake"
import { createMemoryStore } from "../src/stores/memory"
import { defineTool } from "../src/tool"

const runCommand = defineTool({
  name: "bash",
  description: "runs a command",
  input: z.object({ command: z.string() }),
  read_only: false,
  concurrency_safe: false,
  async run(input) {
    return { output: `ran ${input.command}`, is_error: false }
  },
})

const editFile = defineTool({
  name: "edit",
  description: "edits a file",
  input: z.object({}),
  read_only: false,
  concurrency_safe: false,
  edits_files: true,
  async run() {
    return { output: "edited", is_error: false, display: { kind: "todo", items: [{ content: "edited", status: "done" }] } }
  },
})

const call = (id: string, name: string, input: Record<string, unknown> = {}): ProviderEvent[] => [
  { type: "tool_call", id, name, input },
  { type: "done", stop_reason: "tool_use" },
]
const reply = (text: string): ProviderEvent[] => [
  { type: "text", text },
  { type: "usage", usage: { input_tokens: 5, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 } },
  { type: "done", stop_reason: "end_turn" },
]

function setup(turns: ProviderEvent[][], mode: PermissionMode = "ask", store = createMemoryStore()) {
  const controller = createSessionController({
    deps: { store, tools: [runCommand, editFile], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider: createFakeProvider(turns),
    mode,
  })
  const events: SessionEvent[] = []
  controller.subscribe((event) => events.push(event))
  return { controller, events, store }
}

const results = (events: SessionEvent[]) =>
  events.flatMap((event) => (event.type === "tool_result" ? [{ output: event.output, is_error: event.is_error }] : []))

test("a permission ask is an event, and answering it runs the tool", async () => {
  const { controller, events } = setup([call("1", "bash", { command: "ls" }), reply("done")])
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.resolvePermission(event.id, "allow")
  })
  controller.send("list files")
  await controller.idle()
  expect(events.some((event) => event.type === "permission_request" && event.tool === "bash")).toBe(true)
  expect(results(events)).toEqual([{ output: "ran ls", is_error: false }])
  expect(controller.state().running).toBe(false)
})

test("a denied ask becomes an error result and the turn carries on", async () => {
  const { controller, events } = setup([call("1", "bash", { command: "rm -rf x" }), reply("ok")])
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.resolvePermission(event.id, "deny")
  })
  controller.send("clean up")
  await controller.idle()
  expect(results(events)).toEqual([{ output: "permission denied: denied by user", is_error: true }])
  expect(events.at(-1)).toEqual({ type: "status", running: false })
})

test("always-allow answers later identical calls without asking", async () => {
  const { controller, events } = setup([
    call("1", "bash", { command: "bun test" }),
    call("2", "bash", { command: "bun test" }),
    reply("green"),
  ])
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.resolvePermission(event.id, "always")
  })
  controller.send("run the tests twice")
  await controller.idle()
  expect(events.filter((event) => event.type === "permission_request")).toHaveLength(1)
  expect(results(events)).toHaveLength(2)
})

test("accept_edits lets file edits through but still asks for bash", async () => {
  const { controller, events } = setup([call("1", "edit"), call("2", "bash", { command: "ls" }), reply("ok")], "accept_edits")
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.resolvePermission(event.id, "allow")
  })
  controller.send("fix it")
  await controller.idle()
  const asks = events.filter((event) => event.type === "permission_request")
  expect(asks.map((ask) => (ask.type === "permission_request" ? ask.tool : ""))).toEqual(["bash"])
})

test("interrupting during an open ask denies it and ends the turn", async () => {
  const { controller, events } = setup([call("1", "bash", { command: "ls" }), reply("never")])
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.interrupt()
  })
  controller.send("list")
  await controller.idle()
  expect(events).toContainEqual(expect.objectContaining({ type: "permission_resolved", verdict: "deny" }))
  expect(events).toContainEqual(expect.objectContaining({ type: "turn_end", reason: "aborted" }))
})

test("a message sent mid-turn queues and runs after the turn", async () => {
  const { controller, events } = setup([reply("first"), reply("second")])
  controller.send("one")
  controller.send("two")
  expect(controller.state().queue).toEqual(["two"])
  await controller.idle()
  const users = events.flatMap((event) => (event.type === "user" ? [event.text] : []))
  expect(users).toEqual(["one", "two"])
  expect(controller.state().queue).toEqual([])
})

test("a client's instructions reach the model on every later turn until removed", async () => {
  const fake = createFakeProvider([reply("first"), reply("second")])
  const systemTexts: string[] = []
  const provider: ModelProvider = {
    ...fake,
    stream(request, signal) {
      const system = request.messages.filter((message) => message.role === "system")
      systemTexts.push(system.flatMap((message) => message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))).join("\n"))
      return fake.stream(request, signal)
    },
  }
  const controller = createSessionController({
    deps: { store: createMemoryStore(), tools: [], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider,
  })
  const remove = controller.instruct("Replies are read aloud.")
  controller.send("one")
  await controller.idle()
  remove()
  controller.send("two")
  await controller.idle()
  expect(systemTexts[0]).toContain("Replies are read aloud.")
  expect(systemTexts[1]).not.toContain("Replies are read aloud.")
})

test("a resumed session carries its messages, tool displays, and usage", async () => {
  const store = createMemoryStore()
  const first = setup([call("1", "edit"), reply("done")], "full_access", store)
  first.controller.send("edit it")
  await first.controller.idle()
  const session_id = first.controller.state().session_id!

  const second = setup([], "ask", store)
  expect(await second.controller.resume(session_id)).toBe(true)
  const loaded = second.events.find((event) => event.type === "session")
  if (loaded?.type !== "session") throw new Error("no session event")
  expect(loaded.title).toBe("edit it")
  expect(loaded.messages.length).toBeGreaterThan(2)
  expect(loaded.displays["1"]).toEqual({ kind: "todo", items: [{ content: "edited", status: "done" }] })
  expect(loaded.usage.input_tokens).toBe(5)
})

test("commands that rewrite the conversation are refused while a turn runs", async () => {
  const { controller, events } = setup([reply("busy")])
  controller.send("go")
  controller.clear()
  await controller.idle()
  expect(events).toContainEqual({ type: "notice", text: "wait for the current turn to finish, or interrupt it" })
})

test("events a listener triggers arrive after the current event, in one order for all", async () => {
  const { controller, events } = setup([call("1", "bash", { command: "ls" }), reply("done")])
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.resolvePermission(event.id, "allow")
  })
  const seen: SessionEvent["type"][] = []
  controller.subscribe((event) => seen.push(event.type))
  controller.send("list")
  await controller.idle()
  expect(seen.indexOf("permission_request")).toBeLessThan(seen.indexOf("permission_resolved"))
  expect(events.map((event) => event.type)).toEqual(seen)
})
