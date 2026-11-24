// Text to speech with Kokoro-82M (Apache 2.0), run locally on the CPU. The model
// downloads once, about 330 MB, into ~/.adcode/voice/kokoro.

import { homedir } from "node:os"
import { join } from "node:path"
import type { PreflightResult } from "@adcode/core"
import type { KokoroTTS } from "kokoro-js"
import type { Speaker } from "../voice"
import { playCommand, playWav } from "./player"

export const DEFAULT_KOKORO_VOICE = "af_heart"

const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX"
const CACHE_DIR = join(homedir(), ".adcode", "voice", "kokoro")

type KokoroVoice = keyof KokoroTTS["voices"]

export function createKokoroSpeaker(voice: string = DEFAULT_KOKORO_VOICE): Speaker {
  let model: Promise<KokoroTTS> | undefined
  // A failed load is forgotten, so the next start tries again.
  const load = () => {
    model ??= loadModel().catch((error: unknown) => {
      model = undefined
      throw error
    })
    return model
  }

  return {
    async preflight(): Promise<PreflightResult> {
      if (!playCommand()) return { ok: false, message: "voice replies need an audio player such as afplay, paplay or ffplay" }
      const loaded = await load().then(
        (tts) => (voice in tts.voices ? undefined : `unknown Kokoro voice "${voice}"; try one of ${Object.keys(tts.voices).join(", ")}`),
        (error: unknown) => `could not load the Kokoro voice model: ${String(error)}`,
      )
      return loaded ? { ok: false, message: loaded } : { ok: true }
    },

    async speak(text, signal) {
      const tts = await load()
      const { TextSplitterStream } = await import("kokoro-js")
      // Given a plain string, kokoro-js never closes its splitter, so the last sentence
      // is never spoken and the stream waits forever; a closed splitter avoids both.
      const splitter = new TextSplitterStream()
      splitter.push(text)
      splitter.close()
      // Generating takes about as long as playing, so each sentence plays while the
      // next is generated, and speech starts after one sentence, not the whole reply.
      const sentences = tts.stream(splitter, { voice: voice as KokoroVoice })
      let next = sentences.next()
      while (!signal.aborted) {
        const sentence = await next
        if (sentence.done) return
        next = sentences.next()
        await playWav(new Uint8Array(sentence.value.audio.toWav()), signal)
      }
      // Cut off mid-reply, the sentence still generating is dropped, and a failure in it
      // mustn't surface as an unhandled rejection.
      void next.catch(() => undefined)
    },
  }
}

// Loaded on first use, so adcode starts without pulling in the ONNX runtime.
async function loadModel(): Promise<KokoroTTS> {
  const { env } = await import("@huggingface/transformers")
  env.cacheDir = CACHE_DIR
  const { KokoroTTS } = await withoutGlobalCrashHandlers(() => import("kokoro-js"))
  return KokoroTTS.from_pretrained(MODEL, { dtype: "fp32", device: "cpu" })
}

const CRASH_EVENTS = ["unhandledRejection", "uncaughtException"] as const

// SAFETY: Kokoro's phonemizer is compiled with Emscripten, which on import adds
// process handlers that rethrow, so any stray rejection anywhere would kill adcode.
async function withoutGlobalCrashHandlers<T>(load: () => Promise<T>): Promise<T> {
  const before = CRASH_EVENTS.map((event) => new Set(process.listeners(event)))
  const loaded = await load()
  CRASH_EVENTS.forEach((event, index) =>
    process.listeners(event)
      .filter((listener) => !before[index]?.has(listener))
      .forEach((listener) => process.removeListener(event, listener)),
  )
  return loaded
}
