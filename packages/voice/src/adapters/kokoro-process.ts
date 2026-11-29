// Kokoro in its own process: a synthesis blocks the thread it runs on for seconds,
// which in adcode would freeze the TUI, the microphone and the model stream. Its
// native runtime crashes in a Bun worker thread, so it gets a whole process.

import { homedir } from "node:os"
import { join } from "node:path"
import type { KokoroTTS } from "kokoro-js"

export type KokoroJob = { kind: "load" } | { kind: "synthesize"; text: string }
export type KokoroMessage = { id: number; voice: string; job: KokoroJob }
// `samples` (Kokoro's own 24 kHz) is set for a synthesis, `error` for a failure, and
// neither for a finished load.
export type KokoroReply = { id: number; samples?: Int16Array; error?: string }

const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX"
const CACHE_DIR = join(homedir(), ".adcode", "voice", "kokoro")

type KokoroVoice = keyof KokoroTTS["voices"]

let model: Promise<KokoroTTS> | undefined

if (import.meta.main) {
  process.on("message", async (message: KokoroMessage) => {
    const reply = await run(message).catch((error: unknown): KokoroReply => ({ id: message.id, error: String(error) }))
    process.send?.(reply)
  })
  // Without adcode on the other end there is no one to speak for.
  process.on("disconnect", () => process.exit(0))
}

async function run(message: KokoroMessage): Promise<KokoroReply> {
  // A failed load is forgotten, so the next start tries again.
  model ??= loadModel().catch((error: unknown) => {
    model = undefined
    throw error
  })
  const tts = await model
  if (!(message.voice in tts.voices)) {
    return { id: message.id, error: `unknown Kokoro voice "${message.voice}"; try one of ${Object.keys(tts.voices).join(", ")}` }
  }
  const voice = message.voice as KokoroVoice
  if (message.job.kind === "load") {
    // The first synthesis after loading is the slowest; one here, while voice starts,
    // takes about 1.5 s off the first reply.
    await tts.generate("Ready.", { voice })
    return { id: message.id }
  }
  const audio = await tts.generate(message.job.text, { voice })
  return { id: message.id, samples: toInt16(trimSilence(audio.audio, audio.sampling_rate)) }
}

// Kokoro pads each clip with about 0.4 s of silence before and 0.55 s after, which
// between sentences adds up to a second of dead air. This keeps a short breath instead.
const KEEP_BEFORE_SECONDS = 0.05
const KEEP_AFTER_SECONDS = 0.15
// RMS loudness over 10 ms below which a stretch counts as silence.
const SILENCE_LEVEL = 0.01

function trimSilence(samples: Float32Array, rate: number): Float32Array {
  const window = Math.round(rate / 100)
  const loud: number[] = []
  for (let start = 0; start + window <= samples.length; start += window) {
    let sum = 0
    for (let index = start; index < start + window; index++) sum += (samples[index] ?? 0) ** 2
    if (Math.sqrt(sum / window) > SILENCE_LEVEL) loud.push(start)
  }
  const first = loud.at(0)
  const last = loud.at(-1)
  if (first === undefined || last === undefined) return samples
  const begin = Math.max(0, first - Math.round(KEEP_BEFORE_SECONDS * rate))
  return samples.subarray(begin, Math.min(samples.length, last + window + Math.round(KEEP_AFTER_SECONDS * rate)))
}

function toInt16(samples: Float32Array): Int16Array {
  return Int16Array.from(samples, (sample) => Math.round(Math.max(-1, Math.min(1, sample)) * 32767))
}

async function loadModel(): Promise<KokoroTTS> {
  const { env } = await import("@huggingface/transformers")
  env.cacheDir = CACHE_DIR
  const { KokoroTTS } = await import("kokoro-js")
  return KokoroTTS.from_pretrained(MODEL, { dtype: "fp32", device: "cpu" })
}
