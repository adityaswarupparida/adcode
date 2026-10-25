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

test("a permission ask shows a prompt and y allows the tool", async () => {
  const { controller, app } = setup([
    [{ type: "tool_call", id: "1", name: "bash", input: { command: "echo from-bash" } }, { type: "done", stop_reason: "tool_use" }],
    [{ type: "text", text: "listed" }, { type: "done", stop_reason: "end_turn" }],
  ])
  await type(app, "list")
  app.stdin.write("\r")
  await settle()
  expect(app.lastFrame()).toContain('allow bash({"command":"echo from-bash"})? [y]es / [a]lways / [N]o')
  app.stdin.write("y")
  await controller.idle()
  await settle()
  expect(allOutput(app)).toContain("from-bash")
  expect(app.lastFrame()).not.toContain("[y]es")
  app.unmount()
})
