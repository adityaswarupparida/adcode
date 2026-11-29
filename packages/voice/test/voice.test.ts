// Voice as a controller client: a spoken phrase becomes a message, replies are read
// aloud in order as they stream, and the microphone is deaf while they play.

import { test, expect } from "bun:test"
import {
  createSessionController,
  createFakeProvider,
  createFileState,
  createMemoryStore,
  DEFAULT_MODELS_CONFIG,
  type ProviderEvent,
} from "@adcode/core"
import type { SessionEvent } from "@adcode/protocol"
import { FRAME_MS, FRAME_SAMPLES } from "../src/audio"
import { firstAvailableSpeaker } from "../src/adapters/fallback"
import { createVoice, type Microphone, type Speaker, type Transcriber, type VoiceEvent } from "../src/voice"

const frameBytes = (sample: number) =>
  new Uint8Array(new Int16Array(FRAME_SAMPLES).map((_, index) => (index % 2 === 0 ? sample : -sample)).buffer)
const phrase = (ms: number) => Array.from({ length: Math.ceil(ms / FRAME_MS) }, () => frameBytes(6000))
const pause = (ms: number) => Array.from({ length: Math.ceil(ms / FRAME_MS) }, () => frameBytes(0))

// Silent speech for speakers a test never uses.
const mute = { synthesize: async () => new Uint8Array(), play: async () => {} }

// With `instant`, playback ends at once; otherwise it lasts until the test calls
// `playback.finish()` or the voice cuts it off.
function setup(turns: ProviderEvent[][], transcripts: string[], instant = false) {
  const controller = createSessionController({
    deps: { store: createMemoryStore(), tools: [], cwd: process.cwd(), files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider: createFakeProvider(turns),
  })
  const mic = { send: (_chunk: Uint8Array) => {}, stopped: false }
  const microphone: Microphone = {
    preflight: async () => ({ ok: true }),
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
    preflight: async () => ({ ok: true }),
    transcribe: async (audio) => {
      heard.push(audio.length)
      return { ok: true, text: transcripts.shift() ?? "" }
    },
  }
  // The fake "audio" is the sentence's own text, so playback can say what it played.
  const spoken: string[] = []
  const cut: string[] = []
  const playback = { finish: () => {} }
  const speaker: Speaker = {
    preflight: async () => ({ ok: true }),
    synthesize: async (text) => new TextEncoder().encode(text),
    play: (wav, signal) =>
      new Promise((resolve) => {
        const text = new TextDecoder().decode(wav)
        spoken.push(text)
        if (instant) return resolve()
        playback.finish = () => resolve()
        signal.addEventListener("abort", () => {
          cut.push(text)
          resolve()
        })
      }),
  }
  const voice = createVoice({ controller, microphone, transcriber, speaker })
  const events: VoiceEvent[] = []
  voice.subscribe((event) => events.push(event))
  const session: SessionEvent[] = []
  controller.subscribe((event) => session.push(event))
  const say = (chunks: Uint8Array[]) => chunks.forEach((chunk) => mic.send(chunk))
  return { controller, voice, mic, say, heard, spoken, cut, playback, events, session }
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

test("a spoken phrase becomes a message and the reply's prose is read aloud", async () => {
  const { controller, voice, say, spoken, events, session } = setup(reply, ["fix the retry"])
  expect(await voice.start()).toBe(true)
  expect(voice.state()).toBe("listening")
  say([...pause(300), ...phrase(600), ...pause(1000)])
  await until(() => spoken.length > 0)
  await controller.idle()
  expect(session).toContainEqual({ type: "user", text: "fix the retry" })
  expect(spoken).toEqual(["I fixed the retry in loop.ts."])
  expect(voice.state()).toBe("speaking")
  const states = events.flatMap((event) => (event.type === "state" ? [event.state] : []))
  expect(states).toEqual(["starting", "listening", "hearing", "transcribing", "listening", "speaking"])
  voice.stop()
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
  await until(() => voice.state() === "listening")
  say([...phrase(600), ...pause(1000)])
  await until(() => heard.length === 2)
  voice.stop()
})

test("hush cuts the reply off and keeps listening", async () => {
  const { controller, voice, say, spoken } = setup(reply, ["fix the retry"])
  await voice.start()
  say([...phrase(600), ...pause(1000)])
  await until(() => spoken.length > 0)
  await controller.idle()
  expect(voice.hush()).toBe(true)
  expect(voice.state()).toBe("listening")
  expect(voice.hush()).toBe(false)
  voice.stop()
})

test("a step's narration is spoken as it comes, then the answer", async () => {
  const { controller, voice, spoken } = setup(
    [
      [{ type: "text", text: "Let me check the loop." }, { type: "tool_call", id: "1", name: "missing", input: {} }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "The loop is fine." }, { type: "done", stop_reason: "end_turn" }],
    ],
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

const twoAnswers: ProviderEvent[][] = [
  [{ type: "text", text: "First answer." }, { type: "done", stop_reason: "end_turn" }],
  [{ type: "text", text: "Second answer." }, { type: "done", stop_reason: "end_turn" }],
]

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

test("a missing piece is reported on start and voice stays off", async () => {
  const { controller } = setup(reply, [])
  const missing = async () => ({ ok: false as const, message: "voice needs whisper.cpp" })
  const voice = createVoice({
    controller,
    microphone: { preflight: async () => ({ ok: true }), capture: async () => undefined },
    transcriber: { preflight: missing, transcribe: async () => ({ ok: true, text: "" }) },
    speaker: { preflight: async () => ({ ok: true }), ...mute },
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
  const ready = { resolve: () => {} }
  const voice = createVoice({
    controller,
    microphone: { preflight: async () => ({ ok: true }), capture: async () => undefined },
    transcriber: { preflight: async () => ({ ok: true }), transcribe: async () => ({ ok: true, text: "" }) },
    speaker: {
      preflight: () => new Promise((resolve) => (ready.resolve = () => resolve({ ok: true }))),
      ...mute,
    },
  })
  const starting = voice.start()
  expect(voice.state()).toBe("starting")
  voice.stop()
  expect(voice.state()).toBe("off")
  ready.resolve()
  expect(await starting).toBe(false)
  expect(voice.state()).toBe("off")
  expect(mic.stopped).toBe(false)
})

test("the first speaker that passes its check does the speaking", async () => {
  const spoken: string[] = []
  const speaker = (name: string, ok: boolean): Speaker => ({
    preflight: async () => (ok ? { ok: true } : { ok: false, message: `${name} is missing` }),
    synthesize: async (text) => new TextEncoder().encode(`${name}: ${text}`),
    play: async (wav) => {
      spoken.push(new TextDecoder().decode(wav))
    },
  })
  const preferred = firstAvailableSpeaker([speaker("kokoro", false), speaker("say", true)])
  expect(await preferred.preflight()).toEqual({ ok: true })
  await preferred.play(await preferred.synthesize("hello"), new AbortController().signal)
  expect(spoken).toEqual(["say: hello"])
  expect(await firstAvailableSpeaker([speaker("kokoro", false), speaker("say", false)]).preflight()).toEqual({
    ok: false,
    message: "kokoro is missing\nsay is missing",
  })
})
