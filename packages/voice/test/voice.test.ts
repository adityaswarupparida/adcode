// Voice as a controller client: a spoken phrase becomes a message, the reply is
// read aloud, and the microphone is deaf while it plays.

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

function setup(turns: ProviderEvent[][], transcripts: string[]) {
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
  // Playback lasts until the test ends it or the voice cuts it off.
  const spoken: string[] = []
  const playback = { finish: () => {} }
  const speaker: Speaker = {
    preflight: async () => ({ ok: true }),
    speak: (text, signal) =>
      new Promise((resolve) => {
        spoken.push(text)
        playback.finish = () => resolve()
        signal.addEventListener("abort", () => resolve())
      }),
  }
  const voice = createVoice({ controller, microphone, transcriber, speaker })
  const events: VoiceEvent[] = []
  voice.subscribe((event) => events.push(event))
  const session: SessionEvent[] = []
  controller.subscribe((event) => session.push(event))
  const say = (chunks: Uint8Array[]) => chunks.forEach((chunk) => mic.send(chunk))
  return { controller, voice, mic, say, heard, spoken, playback, events, session }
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

test("only the answer after the last tool call is read, not the narration before it", async () => {
  const { controller, voice, spoken } = setup(
    [
      [{ type: "text", text: "Let me check the loop." }, { type: "tool_call", id: "1", name: "missing", input: {} }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "The loop is fine." }, { type: "done", stop_reason: "end_turn" }],
    ],
    [],
  )
  await voice.start()
  controller.send("check the loop")
  await controller.idle()
  await until(() => spoken.length > 0)
  expect(spoken).toEqual(["The loop is fine."])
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
    speaker: { preflight: async () => ({ ok: true }), speak: async () => {} },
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
      speak: async () => {},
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
    speak: async (text) => {
      spoken.push(`${name}: ${text}`)
    },
  })
  const preferred = firstAvailableSpeaker([speaker("kokoro", false), speaker("say", true)])
  expect(await preferred.preflight()).toEqual({ ok: true })
  await preferred.speak("hello", new AbortController().signal)
  expect(spoken).toEqual(["say: hello"])
  expect(await firstAvailableSpeaker([speaker("kokoro", false), speaker("say", false)]).preflight()).toEqual({
    ok: false,
    message: "kokoro is missing\nsay is missing",
  })
})
