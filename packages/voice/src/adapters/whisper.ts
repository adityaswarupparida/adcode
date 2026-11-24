// Speech to text with whisper.cpp, run locally. Each phrase is written to a
// temporary WAV file and transcribed by a fresh `whisper-cli`.

import { rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { PreflightResult } from "@adcode/core"
import { encodeWav } from "../audio"
import type { Transcriber } from "../voice"

export const DEFAULT_WHISPER_MODEL = join(homedir(), ".adcode", "voice", "ggml-base.en.bin")

const BINARY = "whisper-cli"

export function createWhisperTranscriber(model_path = DEFAULT_WHISPER_MODEL): Transcriber {
  // English-only models are named *.en.bin; the others detect the language.
  const language = basename(model_path).includes(".en.") ? "en" : "auto"
  return {
    async preflight(): Promise<PreflightResult> {
      if (!Bun.which(BINARY)) return { ok: false, message: "voice needs whisper.cpp for speech to text: brew install whisper-cpp" }
      if (await Bun.file(model_path).exists()) return { ok: true }
      return {
        ok: false,
        message: `voice needs a Whisper model at ${model_path}: curl -L --create-dirs -o ${model_path} ${modelUrl(model_path)}`,
      }
    },

    async transcribe(audio, signal) {
      const path = join(tmpdir(), `adcode-voice-${crypto.randomUUID()}.wav`)
      await Bun.write(path, encodeWav(audio))
      const proc = Bun.spawn([BINARY, "-m", model_path, "-f", path, "-l", language, "-nt", "-np"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal,
      })
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      const code = await proc.exited
      await rm(path, { force: true })
      if (code !== 0) return { ok: false, message: stderr.trim().split("\n").at(-1) || `${BINARY} exited with code ${code}` }
      return { ok: true, text: cleanTranscript(stdout) }
    },
  }
}

// Whisper marks non-speech in brackets or asterisks ("[BLANK_AUDIO]", "(wind)",
// "*cough*"); without them, text with no letters or digits was not speech.
export function cleanTranscript(text: string): string {
  const spoken = text
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : ""
}

// The official ggml models are published under their file names.
function modelUrl(model_path: string): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${basename(model_path)}`
}
