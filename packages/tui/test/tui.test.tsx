// The TUI as a controller client: typed input becomes a turn, a permission ask
// shows as a prompt answered by a key, and a message typed mid-turn queues.

import { test, expect } from "bun:test"
import { render } from "ink-testing-library"
import {
  createSessionController,
  createFakeProvider,
  createFileState,
  createMemoryStore,
  bash,
  DEFAULT_MODELS_CONFIG,
  type ProviderEvent,
} from "@adcode/core"
import { App } from "../src/index"

function setup(turns: ProviderEvent[][]) {
  const controller = createSessionController({
    deps: { store: createMemoryStore(), tools: [bash], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider: createFakeProvider(turns),
  })
  return { controller, app: render(<App controller={controller} />) }
}

// Ink reads input on the next tick, so give it a moment between keys.
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

async function type(app: ReturnType<typeof render>, text: string) {
  for (const ch of text) {
    app.stdin.write(ch)
    await settle()
  }
}

const allOutput = (app: ReturnType<typeof render>) => app.frames.join("\n")

test("typing a message and pressing enter runs a turn and shows the reply", async () => {
  const { controller, app } = setup([[{ type: "text", text: "hello back" }, { type: "done", stop_reason: "end_turn" }]])
  await type(app, "hi")
  app.stdin.write("\r")
  await settle()
  await controller.idle()
  await settle()
  expect(allOutput(app)).toContain("› hi")
  expect(allOutput(app)).toContain("hello back")
  app.unmount()
})

const askTwice: ProviderEvent[][] = [
  [{ type: "tool_call", id: "1", name: "bash", input: { command: "echo from-bash" } }, { type: "done", stop_reason: "tool_use" }],
  [{ type: "tool_call", id: "2", name: "bash", input: { command: "echo from-bash" } }, { type: "done", stop_reason: "tool_use" }],
  [{ type: "text", text: "listed" }, { type: "done", stop_reason: "end_turn" }],
]

async function startAsking(turns: ProviderEvent[][]) {
  const setup_result = setup(turns)
  await type(setup_result.app, "list")
  setup_result.app.stdin.write("\r")
  await settle()
  return setup_result
}

test("a permission ask replaces the input with a box of options, and enter picks yes", async () => {
  const { controller, app } = await startAsking(askTwice.slice(1))
  const frame = app.lastFrame() ?? ""
  expect(frame).toContain("Bash command")
  expect(frame).toContain("echo from-bash")
  expect(frame).toContain("❯ 1. Yes")
  expect(frame).toContain("2. Yes, and don't ask again for this command this session")
  expect(frame).toContain("3. No (esc)")
  expect(frame).not.toContain("› ▏")
  app.stdin.write("\r")
  await controller.idle()
  await settle()
  expect(allOutput(app)).toContain("from-bash")
  expect(app.lastFrame()).not.toContain("Do you want to proceed?")
  app.unmount()
})

test("arrow down and enter picks always, so the same command isn't asked again", async () => {
  const { controller, app } = await startAsking(askTwice)
  let asks = 1
  controller.subscribe((event) => {
    if (event.type === "permission_request") asks += 1
  })
  app.stdin.write("\u001B[B")
  await settle()
  expect(app.lastFrame()).toContain("❯ 2. Yes, and don't ask again")
  app.stdin.write("\r")
  await controller.idle()
  await settle()
  expect(asks).toBe(1)
  expect(allOutput(app)).toContain("listed")
  app.unmount()
})

test("3 denies the call", async () => {
  const { controller, app } = await startAsking(askTwice.slice(1))
  app.stdin.write("3")
  await controller.idle()
  await settle()
  expect(allOutput(app)).toContain("permission denied")
  app.unmount()
})

test("reasoning and the answer both stay in the transcript after the turn", async () => {
  const { controller, app } = setup([
    [
      { type: "thinking", text: "the user wants a greeting" },
      { type: "text", text: "hello there" },
      { type: "done", stop_reason: "end_turn" },
    ],
  ])
  await type(app, "hi")
  app.stdin.write("\r")
  await controller.idle()
  await settle()
  // Static output is printed once, so the last frame is only the footer; check everything printed.
  const printed = allOutput(app)
  expect(printed).toContain("the user wants a greeting")
  expect(printed).toContain("hello there")
  expect(printed.indexOf("the user wants a greeting")).toBeLessThan(printed.lastIndexOf("hello there"))
  app.unmount()
})
