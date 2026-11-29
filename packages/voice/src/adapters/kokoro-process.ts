// Kokoro in its own process: a synthesis blocks the thread it runs on for seconds,
// which in adcode would freeze the TUI, the microphone and the model stream. Its
// native runtime crashes in a Bun worker thread, so it gets a whole process.

import { homedir } from "node:os"
import { join } from "node:path"
import type { KokoroTTS } from "kokoro-js"

export type KokoroJob = { kind: "load" } | { kind: "synthesize"; text: string }
export type KokoroMessage = { id: number; voice: string; job: KokoroJob }
// `wav` is set for a synthesis, `error` for a failure, and neither for a finished load.
export type KokoroReply = { id: number; wav?: Uint8Array; error?: string }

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
  return { id: message.id, wav: new Uint8Array(audio.toWav()) }
}

async function loadModel(): Promise<KokoroTTS> {
  const { env } = await import("@huggingface/transformers")
  env.cacheDir = CACHE_DIR
  const { KokoroTTS } = await import("kokoro-js")
  return KokoroTTS.from_pretrained(MODEL, { dtype: "fp32", device: "cpu" })
}
