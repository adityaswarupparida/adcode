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
  read,
  DEFAULT_MODELS_CONFIG,
  type ProviderEvent,
} from "@adcode/core"
import { createVoice, type Voice, type VoiceEvent } from "@adcode/voice"
import { App } from "../src/index"

function setup(turns: ProviderEvent[][], show_thinking = false) {
  const controller = createSessionController({
    deps: { store: createMemoryStore(), tools: [bash], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider: createFakeProvider(turns),
  })
  return { controller, app: render(<App controller={controller} show_thinking={show_thinking} />) }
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

test("3 denies the call, and the step line shows it failed", async () => {
  const { controller, app } = await startAsking(askTwice.slice(1))
  app.stdin.write("3")
  await controller.idle()
  await settle()
  expect(allOutput(app)).toContain("↳ Bash(echo from-bash) · ctrl+o to expand · 1 failed")
  app.unmount()
})

const readFour: ProviderEvent[][] = [
  [
    { type: "text", text: "Let me look at the store." },
    ...["a.ts", "b.ts", "c.ts", "d.ts"].map((path, index): ProviderEvent => ({ type: "tool_call", id: `${index}`, name: "glob", input: { pattern: path } })),
    { type: "done", stop_reason: "tool_use" },
  ],
  [{ type: "text", text: "Done." }, { type: "done", stop_reason: "end_turn" }],
]

test("a step's tool calls collapse to one line under the reply", async () => {
  const { controller, app } = setup(readFour)
  await sendAndFinish(controller, app, "look")
  const printed = allOutput(app)
  expect(printed).toContain("Let me look at the store.")
  expect(printed).toContain('↳ Glob("d.ts")  +3 more · ctrl+o to expand')
  expect(printed).not.toContain('Glob("a.ts")')
  app.unmount()
})

test("ctrl+o prints every call of the last step with its result", async () => {
  const { controller, app } = setup(readFour)
  await sendAndFinish(controller, app, "look")
  app.stdin.write("\u000F")
  await settle()
  const printed = allOutput(app)
  for (const path of ["a.ts", "b.ts", "c.ts", "d.ts"]) expect(printed).toContain(`⏺ Glob("${path}")`)
  app.unmount()
})

const reasonThenAnswer: ProviderEvent[][] = [
  [
    { type: "thinking", text: "the user wants a greeting" },
    { type: "text", text: "hello there" },
    { type: "done", stop_reason: "end_turn" },
  ],
]

async function sendAndFinish(controller: ReturnType<typeof setup>["controller"], app: ReturnType<typeof render>, message: string) {
  await type(app, message)
  app.stdin.write("\r")
  await controller.idle()
  await settle()
}

test("reasoning is hidden by default and only the answer is shown", async () => {
  const { controller, app } = setup(reasonThenAnswer)
  await sendAndFinish(controller, app, "hi")
  expect(allOutput(app)).toContain("hello there")
  expect(allOutput(app)).not.toContain("the user wants a greeting")
  app.unmount()
})

test("with show_thinking the reasoning stays in the transcript above the answer", async () => {
  const { controller, app } = setup(reasonThenAnswer, true)
  await sendAndFinish(controller, app, "hi")
  // Static output is printed once, so the last frame is only the footer; check everything printed.
  const printed = allOutput(app)
  expect(printed.indexOf("the user wants a greeting")).toBeGreaterThan(-1)
  expect(printed.indexOf("the user wants a greeting")).toBeLessThan(printed.lastIndexOf("hello there"))
  app.unmount()
})

test("/thinking turns reasoning on for the turns after it", async () => {
  const { controller, app } = setup(reasonThenAnswer)
  await type(app, "/thinking")
  app.stdin.write("\r")
  await settle()
  expect(allOutput(app)).toContain("reasoning shown")
  await sendAndFinish(controller, app, "hi")
  expect(allOutput(app)).toContain("the user wants a greeting")
  app.unmount()
})

test("ctrl+o summarizes a read as a line count instead of printing the file", async () => {
  const controller = createSessionController({
    deps: { store: createMemoryStore(), tools: [read], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider: createFakeProvider([
      [{ type: "tool_call", id: "1", name: "read", input: { path: "package.json" } }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "read it" }, { type: "done", stop_reason: "end_turn" }],
    ]),
  })
  const app = render(<App controller={controller} />)
  await sendAndFinish(controller, app, "read")
  app.stdin.write("\u000F")
  await settle()
  const total = (await Bun.file("package.json").text()).trimEnd().split("\n").length
  expect(allOutput(app)).toContain(`⏺ Read(package.json)\n  ↳ Read ${total} lines`)
  expect(allOutput(app)).not.toContain("1→")
  app.unmount()
})

test("the turn's stat line counts the tokens the model reported generating", async () => {
  const { controller, app } = setup([
    [
      { type: "text", text: "a short answer" },
      { type: "usage", usage: { input_tokens: 900, output_tokens: 42, cache_read_tokens: 0, cache_write_tokens: 0 } },
      { type: "done", stop_reason: "end_turn" },
    ],
  ])
  await sendAndFinish(controller, app, "hi")
  expect(allOutput(app)).toMatch(/\d+s · ↓ 42 tokens/)
  app.unmount()
})

test("without a reported count the stat line estimates from what streamed", async () => {
  const { controller, app } = setup([[{ type: "text", text: "x".repeat(400) }, { type: "done", stop_reason: "end_turn" }]])
  await sendAndFinish(controller, app, "hi")
  expect(allOutput(app)).toMatch(/\d+s · ↓ 100 tokens/)
  app.unmount()
})

// A voice whose microphone never hears anything; `ready` false makes its transcriber missing.
function quietVoice(controller: ReturnType<typeof setup>["controller"], ready = true): Voice {
  return createVoice({
    controller,
    microphone: {
      preflight: async () => ({ ok: true }),
      capture: (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
    },
    transcriber: {
      preflight: async () => (ready ? { ok: true } : { ok: false, message: "voice needs whisper.cpp" }),
      transcribe: async () => ({ ok: true, text: "" }),
    },
    speaker: { preflight: async () => ({ ok: true }), synthesize: async () => new Int16Array() },
    player: { preflight: async () => ({ ok: true }), open: () => ({ play: async () => {}, close: async () => {} }) },
  })
}

test("/voice turns listening on and off, and the footer shows it", async () => {
  const { controller } = setup([])
  const app = render(<App controller={controller} voice={quietVoice(controller)} />)
  await type(app, "/voice")
  app.stdin.write("\r")
  await settle()
  expect(allOutput(app)).toContain("voice on")
  expect(app.lastFrame()).toContain("● listening")
  await type(app, "/voice")
  app.stdin.write("\r")
  await settle()
  expect(allOutput(app)).toContain("voice off")
  expect(app.lastFrame()).not.toContain("listening")
  app.unmount()
})

test("/voice with a missing piece says what to install and stays off", async () => {
  const { controller } = setup([])
  const app = render(<App controller={controller} voice={quietVoice(controller, false)} />)
  await type(app, "/voice")
  app.stdin.write("\r")
  await settle()
  expect(allOutput(app)).toContain("✗ voice needs whisper.cpp")
  expect(app.lastFrame()).not.toContain("listening")
  app.unmount()
})

test("what the voice is saying shows as a caption under the input", async () => {
  const { controller } = setup([])
  const listeners = new Set<(event: VoiceEvent) => void>()
  const voice: Voice = {
    start: async () => true,
    stop: () => {},
    hush: () => false,
    interruptible: () => false,
    state: () => "speaking",
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const app = render(<App controller={controller} voice={voice} />)
  await settle()
  listeners.forEach((listener) => listener({ type: "caption", text: "I fixed the retry" }))
  await settle()
  const frame = app.lastFrame() ?? ""
  expect(frame).toContain("♪ I fixed the retry")
  expect(frame.indexOf("♪ I fixed the retry")).toBeGreaterThan(frame.lastIndexOf("› "))
  listeners.forEach((listener) => listener({ type: "caption", text: "" }))
  await settle()
  expect(app.lastFrame()).not.toContain("♪")
  app.unmount()
})

test("a reply's <say> tags aren't shown; what was said reads as its opening", async () => {
  const { controller, app } = setup([
    [{ type: "text", text: "<say>I fixed the retry.</say>\n\nThe loop now waits." }, { type: "done", stop_reason: "end_turn" }],
  ])
  await sendAndFinish(controller, app, "fix it")
  expect(allOutput(app)).toContain("I fixed the retry.")
  expect(allOutput(app)).not.toContain("<say>")
  expect(allOutput(app)).not.toContain("</say>")
  app.unmount()
})
