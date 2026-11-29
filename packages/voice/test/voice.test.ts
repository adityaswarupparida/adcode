// Voice as a controller client: a spoken phrase becomes a message, what each reply says
// aloud is spoken in order as it streams, and the microphone is deaf while it plays.

import { test, expect } from "bun:test"
import {
  createSessionController,
  createFakeProvider,
  bash,
  createFileState,
  createMemoryStore,
  DEFAULT_MODELS_CONFIG,
  type ModelProvider,
  type ProviderEvent,
} from "@adcode/core"
import type { SessionEvent } from "@adcode/protocol"
import { FRAME_MS, FRAME_SAMPLES } from "../src/audio"
import { firstAvailableSpeaker } from "../src/adapters/fallback"
import {
  createVoice,
  SPOKEN_REPLY_INSTRUCTIONS,
  type Microphone,
  type Player,
  type Speaker,
  type Transcriber,
  type VoiceEvent,
} from "../src/voice"

const frameBytes = (sample: number) =>
  new Uint8Array(new Int16Array(FRAME_SAMPLES).map((_, index) => (index % 2 === 0 ? sample : -sample)).buffer)
const phrase = (ms: number) => Array.from({ length: Math.ceil(ms / FRAME_MS) }, () => frameBytes(6000))
const pause = (ms: number) => Array.from({ length: Math.ceil(ms / FRAME_MS) }, () => frameBytes(0))

// The fake "audio" is the text itself, one sample per character, so a player can say what it played.
const encode = (text: string) => Int16Array.from(text, (character) => character.charCodeAt(0))
const decode = (samples: Int16Array) => String.fromCharCode(...samples)

const ready = async () => ({ ok: true as const })
const silentSpeaker: Speaker = { preflight: ready, synthesize: async () => new Int16Array() }
const silentPlayer: Player = { preflight: ready, open: () => ({ play: async () => {}, close: async () => {} }) }

// With `instant`, each clip ends at once; otherwise it plays until the test calls
// `playback.finish()` or the voice cuts it off. `headphones` lets the user talk over it.
function setup(turns: ProviderEvent[][], transcripts: string[], instant = false, options: { headphones?: boolean } = {}) {
  const fake = createFakeProvider(turns)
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
    deps: { store: createMemoryStore(), tools: [bash], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider,
  })
  const mic = { send: (_chunk: Uint8Array) => {}, stopped: false }
  const microphone: Microphone = {
    preflight: ready,
    capture: (signal, onAudio) =>
      new Promise((resolve) => {
        mic.send = onAudio
        signal.addEventListener("abort", () => {
          mic.stopped = true
          resolve(undefined)
        })
      }),
  }
  const heard: number[] = []
  const transcriber: Transcriber = {
    preflight: ready,
    transcribe: async (audio) => {
      heard.push(audio.length)
      return { ok: true, text: transcripts.shift() ?? "" }
    },
  }
  // While held, synthesis waits until `synthesis.release()`, the way a busy Kokoro would.
  const synthesis = {
    held: false,
    waiting: [] as (() => void)[],
    release() {
      synthesis.held = false
      synthesis.waiting.splice(0).forEach((resume) => resume())
    },
  }
  const speaker: Speaker = {
    preflight: ready,
    synthesize: async (text) => {
      if (synthesis.held) await new Promise<void>((resume) => synthesis.waiting.push(resume))
      return encode(text)
    },
  }
  const spoken: string[] = []
  const cut: string[] = []
  const playback = { finish: () => {} }
  const player: Player = {
    preflight: ready,
    open: (signal) => ({
      play: (samples) =>
        new Promise((resolve) => {
          const text = decode(samples)
          spoken.push(text)
          if (instant) return resolve()
          playback.finish = () => resolve()
          signal.addEventListener("abort", () => {
            cut.push(text)
            resolve()
          })
        }),
      close: async () => {},
    }),
  }
  const headphones = options.headphones ? async () => true : undefined
  const voice = createVoice({ controller, microphone, transcriber, speaker, player, headphones })
  const events: VoiceEvent[] = []
  voice.subscribe((event) => events.push(event))
  const session: SessionEvent[] = []
  controller.subscribe((event) => session.push(event))
  const say = (chunks: Uint8Array[]) => chunks.forEach((chunk) => mic.send(chunk))
  return { controller, voice, mic, say, heard, spoken, cut, playback, synthesis, events, session, systemTexts }
}

async function until(condition: () => boolean) {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 1000) throw new Error("timed out waiting")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const reply: ProviderEvent[][] = [
  [
    { type: "text", text: "I fixed the retry in `packages/core/src/loop.ts`.\n\n```ts\nawait sleep(backoff)\n```" },
    { type: "done", stop_reason: "end_turn" },
  ],
]

const twoAnswers: ProviderEvent[][] = [
  [{ type: "text", text: "First answer." }, { type: "done", stop_reason: "end_turn" }],
  [{ type: "text", text: "Second answer." }, { type: "done", stop_reason: "end_turn" }],
]

test("a spoken phrase is acknowledged at once, becomes a message, and the reply's opening is said", async () => {
  const { controller, voice, say, spoken, playback, events, session } = setup(reply, ["fix the retry"])
  expect(await voice.start()).toBe(true)
  expect(voice.state()).toBe("listening")
  say([...pause(300), ...phrase(600), ...pause(1000)])
  await until(() => spoken.length > 0)
  expect(spoken).toEqual(["Okay."])
  await controller.idle()
  expect(session).toContainEqual({ type: "user", text: "fix the retry" })
  playback.finish()
  await until(() => spoken.length === 2)
  expect(spoken).toEqual(["Okay.", "I fixed the retry in loop.ts."])
  expect(voice.state()).toBe("speaking")
  const states = events.flatMap((event) => (event.type === "state" ? [event.state] : []))
  expect(states.slice(0, 6)).toEqual(["starting", "listening", "hearing", "transcribing", "listening", "speaking"])
  voice.stop()
})

test("while voice is on, the model is told its opening is heard", async () => {
  const { controller, voice, systemTexts } = setup(twoAnswers, [], true)
  await voice.start()
  controller.send("first question")
  await controller.idle()
  voice.stop()
  controller.send("second question")
  await controller.idle()
  expect(systemTexts[0]).toContain(SPOKEN_REPLY_INSTRUCTIONS)
  expect(systemTexts[1]).not.toContain(SPOKEN_REPLY_INSTRUCTIONS)
})

test("the microphone is ignored while a reply plays, and listens again after", async () => {
  const { controller, voice, say, heard, spoken, playback } = setup(reply, ["fix the retry", "thanks"])
  await voice.start()
  say([...phrase(600), ...pause(1000)])
  await until(() => spoken.length > 0)
  await controller.idle()
  say([...phrase(600), ...pause(1000)])
  expect(heard.length).toBe(1)
  playback.finish()
  await until(() => spoken.length === 2)
  playback.finish()
  await until(() => voice.state() === "listening")
  say([...phrase(600), ...pause(1000)])
  await until(() => heard.length === 2)
  voice.stop()
})

test("hush cuts the reply off and keeps listening", async () => {
  const { controller, voice, spoken } = setup(reply, [])
  await voice.start()
  controller.send("fix the retry")
  await controller.idle()
  await until(() => spoken.length > 0)
  expect(voice.hush()).toBe(true)
  expect(voice.state()).toBe("listening")
  expect(voice.hush()).toBe(false)
  voice.stop()
})

const check = (text: string): ProviderEvent[] => [
  { type: "text", text },
  { type: "tool_call", id: crypto.randomUUID(), name: "missing", input: {} },
  { type: "done", stop_reason: "tool_use" },
]

test("a step's note is spoken as it comes, then the answer", async () => {
  const { controller, voice, spoken } = setup(
    [check("Let me check the loop."), [{ type: "text", text: "The loop is fine." }, { type: "done", stop_reason: "end_turn" }]],
    [],
    true,
  )
  await voice.start()
  controller.send("check the loop")
  await controller.idle()
  await until(() => spoken.length === 2)
  expect(spoken).toEqual(["Let me check the loop.", "The loop is fine."])
  voice.stop()
})

test("a step's note still waiting when there's something newer to say is dropped", async () => {
  const { controller, voice, spoken, playback } = setup(
    [
      check("Let me check the loop."),
      check("Now the tests."),
      [{ type: "text", text: "The loop is fine." }, { type: "done", stop_reason: "end_turn" }],
    ],
    [],
  )
  await voice.start()
  controller.send("check the loop")
  await controller.idle()
  await until(() => spoken.length === 1)
  playback.finish()
  await until(() => spoken.length === 2)
  expect(spoken).toEqual(["Let me check the loop.", "The loop is fine."])
  voice.stop()
})

test("sentences written while the voice is busy are said together, as one clip", async () => {
  const { controller, voice, spoken, playback, synthesis } = setup(
    [[{ type: "text", text: "First thing first. " }, { type: "text", text: "Then one more. " }, { type: "text", text: "And another." }, { type: "done", stop_reason: "end_turn" }]],
    [],
  )
  await voice.start()
  synthesis.held = true
  controller.send("go")
  await controller.idle()
  synthesis.release()
  await until(() => spoken.length === 1)
  playback.finish()
  await until(() => spoken.length === 2)
  expect(spoken).toEqual(["First thing first.", "Then one more. And another."])
  voice.stop()
})

test("a question queued mid-turn doesn't cut off the reply before it; both are spoken in order", async () => {
  const { controller, voice, spoken, cut, playback } = setup(twoAnswers, [])
  await voice.start()
  controller.send("first question")
  controller.send("second question")
  await controller.idle()
  await until(() => spoken.length === 1)
  expect(spoken).toEqual(["First answer."])
  playback.finish()
  await until(() => spoken.length === 2)
  expect(spoken).toEqual(["First answer.", "Second answer."])
  expect(cut).toEqual([])
  voice.stop()
})

test("a reply waits while the user is mid-phrase instead of talking over them", async () => {
  const { controller, voice, say, spoken } = setup(reply, [""], true)
  await voice.start()
  say(phrase(600))
  expect(voice.state()).toBe("hearing")
  controller.send("typed while talking")
  await controller.idle()
  expect(spoken).toEqual([])
  say(pause(1000))
  await until(() => spoken.length === 1)
  expect(spoken).toEqual(["I fixed the retry in loop.ts."])
  voice.stop()
})

test("after a hush the rest of that turn stays quiet, and the next turn speaks", async () => {
  const { controller, voice, spoken, cut } = setup(
    [
      [{ type: "text", text: "One. Two. Three." }, { type: "done", stop_reason: "end_turn" }],
      [{ type: "text", text: "Next." }, { type: "done", stop_reason: "end_turn" }],
    ],
    [],
  )
  await voice.start()
  controller.send("count")
  await controller.idle()
  await until(() => spoken.length === 1)
  expect(voice.hush()).toBe(true)
  expect(cut).toEqual(["One."])
  controller.send("again")
  await controller.idle()
  await until(() => spoken.length === 2)
  expect(spoken).toEqual(["One.", "Next."])
  voice.stop()
})

test("a reply with nothing to say aloud still says the turn finished", async () => {
  const { controller, voice, spoken } = setup(
    [[{ type: "text", text: "```ts\nconst x = 1\n```" }, { type: "done", stop_reason: "end_turn" }]],
    [],
    true,
  )
  await voice.start()
  controller.send("show me")
  await controller.idle()
  await until(() => spoken.length === 1)
  expect(spoken).toEqual(["Done. The details are on screen."])
  voice.stop()
})

test("silence and noise that transcribe to nothing send nothing", async () => {
  const { voice, say, heard, session } = setup(reply, [""])
  await voice.start()
  say([...phrase(600), ...pause(1000)])
  await until(() => heard.length === 1)
  await until(() => voice.state() === "listening")
  expect(session.some((event) => event.type === "user")).toBe(false)
  voice.stop()
})

test("when the model writes a <say> block, only that is spoken", async () => {
  const { controller, voice, spoken } = setup(
    [[{ type: "text", text: "<say>I fixed the retry, and the tests pass.</say>\n\nThe loop in `loop.ts` now waits." }, { type: "done", stop_reason: "end_turn" }]],
    [],
    true,
  )
  await voice.start()
  controller.send("fix the retry")
  await controller.idle()
  await until(() => spoken.length === 1)
  expect(spoken).toEqual(["I fixed the retry, and the tests pass."])
  voice.stop()
})

test("the caption shows the words being spoken, building up to the whole clip", async () => {
  const { controller, voice, events, playback } = setup(reply, [])
  await voice.start()
  controller.send("fix the retry")
  await controller.idle()
  const captions = () => events.flatMap((event) => (event.type === "caption" ? [event.text] : []))
  await until(() => captions().includes("I fixed the retry in loop.ts."))
  expect(captions()[0]).toBe("I")
  expect(captions()).toContain("I fixed the retry")
  playback.finish()
  await until(() => voice.state() === "listening")
  expect(captions().at(-1)).toBe("I fixed the retry in loop.ts.")
  voice.stop()
})

const runTests: ProviderEvent[][] = [
  [{ type: "tool_call", id: "1", name: "bash", input: { command: "echo voice-check --quiet" } }, { type: "done", stop_reason: "tool_use" }],
  [{ type: "text", text: "<say>The tests pass.</say>" }, { type: "done", stop_reason: "end_turn" }],
]

test("a permission ask says what it's for, and a spoken yes answers it", async () => {
  const { controller, voice, say, spoken, session } = setup(runTests, ["yeah, go ahead"], true)
  await voice.start()
  controller.send("run the tests")
  await until(() => spoken.includes("Can I run echo voice-check?"))
  say([...phrase(600), ...pause(1000)])
  await controller.idle()
  await until(() => spoken.includes("The tests pass."))
  expect(session).toContainEqual(expect.objectContaining({ type: "permission_resolved", verdict: "allow" }))
  voice.stop()
})

test("while an ask is open, a phrase that isn't an answer is sent as a message", async () => {
  const { controller, voice, say, spoken, session } = setup(runTests, ["what does it run?"], true)
  await voice.start()
  controller.send("run the tests")
  await until(() => spoken.includes("Can I run echo voice-check?"))
  say([...phrase(600), ...pause(1000)])
  await until(() => controller.state().queue.length === 1)
  expect(controller.state().queue).toEqual(["what does it run?"])
  expect(session.some((event) => event.type === "permission_resolved")).toBe(false)
  controller.interrupt()
  voice.stop()
})

test("an ask answered on the keyboard before it's said aloud isn't said", async () => {
  const { controller, voice, spoken, playback, session } = setup(
    [[{ type: "text", text: "<say>Let me check.</say>" }, ...runTests[0]!], ...runTests.slice(1)],
    [],
  )
  await voice.start()
  controller.send("run the tests")
  await until(() => spoken.length === 1)
  const ask = session.find((event) => event.type === "permission_request")
  if (ask?.type !== "permission_request") throw new Error("no permission ask")
  controller.resolvePermission(ask.id, "allow")
  playback.finish()
  await controller.idle()
  await until(() => spoken.length === 2)
  playback.finish()
  expect(spoken).toEqual(["Let me check.", "The tests pass."])
  voice.stop()
})

const explain = (text: string): ProviderEvent[] => [{ type: "text", text: `<say>${text}</say>` }, { type: "done", stop_reason: "end_turn" }]

// Talks over a reply that is playing, then waits until the voice has paused for it.
async function talkOver(context: ReturnType<typeof setup>) {
  context.say(phrase(600))
  await until(() => context.voice.state() === "hearing")
  context.say(pause(1000))
}

test("on headphones, talking over Ade stops it at once, and \"go on\" picks up the clause it cut off", async () => {
  const context = setup([explain("Here is a long answer about the loop.")], ["go on"], false, { headphones: true })
  const { controller, voice, spoken, cut, session } = context
  await voice.start()
  expect(voice.interruptible()).toBe(true)
  controller.send("explain the loop")
  await controller.idle()
  await until(() => spoken.length === 1)
  await talkOver(context)
  expect(cut).toEqual(["Here is a long answer about the loop."])
  await until(() => spoken.length === 2)
  expect(spoken[1]).toBe("Here is a long answer about the loop.")
  expect(session.filter((event) => event.type === "user")).toHaveLength(1)
  voice.stop()
})

test("on headphones, \"stop\" over Ade drops the rest and sends nothing", async () => {
  const context = setup([explain("Here is a long answer about the loop.")], ["okay, stop"], false, { headphones: true })
  const { controller, voice, spoken, session } = context
  await voice.start()
  controller.send("explain the loop")
  await controller.idle()
  await until(() => spoken.length === 1)
  await talkOver(context)
  await until(() => voice.state() === "listening")
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(spoken).toHaveLength(1)
  expect(session.filter((event) => event.type === "user")).toHaveLength(1)
  voice.stop()
})

test("on headphones, a question over Ade replaces what it was saying", async () => {
  const context = setup([explain("Here is a long answer about the loop."), explain("The tests pass.")], ["what about the tests"], false, {
    headphones: true,
  })
  const { controller, voice, spoken, playback, session } = context
  await voice.start()
  controller.send("explain the loop")
  await controller.idle()
  await until(() => spoken.length === 1)
  await talkOver(context)
  await until(() => spoken.length === 2)
  expect(spoken[1]).toBe("Okay.")
  playback.finish()
  await until(() => spoken.length === 3)
  expect(spoken[2]).toBe("The tests pass.")
  expect(session).toContainEqual({ type: "user", text: "what about the tests" })
  voice.stop()
})

test("on headphones, Ade's own voice leaking into the microphone doesn't interrupt it", async () => {
  const context = setup([explain("Here is a long answer about the loop.")], ["a long answer about the loop"], false, { headphones: true })
  const { controller, voice, spoken, session } = context
  await voice.start()
  controller.send("explain the loop")
  await controller.idle()
  await until(() => spoken.length === 1)
  await talkOver(context)
  await until(() => spoken.length === 2)
  expect(spoken[1]).toBe("Here is a long answer about the loop.")
  expect(session.filter((event) => event.type === "user")).toHaveLength(1)
  voice.stop()
})

test("on headphones, a cough over Ade is too short to wait on, and it carries on", async () => {
  const { controller, voice, say, spoken, heard } = setup([explain("Here is a long answer about the loop.")], [], false, { headphones: true })
  await voice.start()
  controller.send("explain the loop")
  await controller.idle()
  await until(() => spoken.length === 1)
  say([...phrase(120), ...pause(1000)])
  await until(() => spoken.length === 2)
  expect(heard).toEqual([])
  voice.stop()
})

test("a missing piece is reported on start and voice stays off", async () => {
  const { controller } = setup(reply, [])
  const missing = async () => ({ ok: false as const, message: "voice needs whisper.cpp" })
  const voice = createVoice({
    controller,
    microphone: { preflight: ready, capture: async () => undefined },
    transcriber: { preflight: missing, transcribe: async () => ({ ok: true, text: "" }) },
    speaker: silentSpeaker,
    player: silentPlayer,
  })
  const errors: string[] = []
  voice.subscribe((event) => event.type === "error" && errors.push(event.message))
  expect(await voice.start()).toBe(false)
  expect(errors).toEqual(["voice needs whisper.cpp"])
  expect(voice.state()).toBe("off")
})

test("stop closes the microphone and stops reacting to the session", async () => {
  const { controller, voice, mic, spoken } = setup(reply, [])
  await voice.start()
  voice.stop()
  expect(mic.stopped).toBe(true)
  expect(voice.state()).toBe("off")
  controller.send("anything")
  await controller.idle()
  expect(spoken).toEqual([])
})

test("stopping while the checks run cancels the start", async () => {
  const { controller, mic } = setup(reply, [])
  const checked = { resolve: () => {} }
  const voice = createVoice({
    controller,
    microphone: { preflight: ready, capture: async () => undefined },
    transcriber: { preflight: ready, transcribe: async () => ({ ok: true, text: "" }) },
    speaker: {
      preflight: () => new Promise((resolve) => (checked.resolve = () => resolve({ ok: true }))),
      synthesize: async () => new Int16Array(),
    },
    player: silentPlayer,
  })
  const starting = voice.start()
  expect(voice.state()).toBe("starting")
  voice.stop()
  expect(voice.state()).toBe("off")
  checked.resolve()
  expect(await starting).toBe(false)
  expect(voice.state()).toBe("off")
  expect(mic.stopped).toBe(false)
})

test("the first speaker that passes its check does the speaking", async () => {
  const speaker = (name: string, ok: boolean): Speaker => ({
    preflight: async () => (ok ? { ok: true } : { ok: false, message: `${name} is missing` }),
    synthesize: async (text) => encode(`${name}: ${text}`),
  })
  const preferred = firstAvailableSpeaker([speaker("kokoro", false), speaker("say", true)])
  expect(await preferred.preflight()).toEqual({ ok: true })
  expect(decode(await preferred.synthesize("hello"))).toBe("say: hello")
  expect(await firstAvailableSpeaker([speaker("kokoro", false), speaker("say", false)]).preflight()).toEqual({
    ok: false,
    message: "kokoro is missing\nsay is missing",
  })
})
