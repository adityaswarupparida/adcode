// Text to speech with macOS's built-in `say`, which needs no download.

import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PreflightResult } from "@adcode/core"
import { SPEECH_SAMPLE_RATE, type Speaker } from "../voice"

// Words per minute; `say` defaults to about 175, slow for summaries a developer skims.
const DEFAULT_RATE = 200

export function createSaySpeaker(options: { voice?: string; rate?: number } = {}): Speaker {
  const voice = options.voice ? ["-v", options.voice] : []
  return {
    async preflight(): Promise<PreflightResult> {
      if (process.platform === "darwin" && Bun.which("say")) return { ok: true }
      return { ok: false, message: "voice replies use macOS's `say`, which isn't available on this system" }
    },

    async synthesize(text) {
      const path = join(tmpdir(), `adcode-voice-${crypto.randomUUID()}.wav`)
      const format = `--data-format=LEI16@${SPEECH_SAMPLE_RATE}`
      // The text goes in on stdin, so one starting with "-" can't be read as a flag.
      const proc = Bun.spawn(["say", ...voice, "-r", String(options.rate ?? DEFAULT_RATE), "-o", path, format, "-f", "-"], {
        stdin: new TextEncoder().encode(text),
        stdout: "ignore",
        stderr: "ignore",
      })
      await proc.exited
      const wav = new Uint8Array(await Bun.file(path).arrayBuffer())
      await rm(path, { force: true })
      return wavSamples(wav)
    },
  }
}

// The samples in a 16-bit PCM WAV file's "data" chunk; `say` writes other chunks before it.
function wavSamples(wav: Uint8Array): Int16Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const id = String.fromCharCode(...wav.subarray(offset, offset + 4))
    const size = view.getUint32(offset + 4, true)
    if (id === "data") return new Int16Array(wav.slice(offset + 8, offset + 8 + size).buffer)
    offset += 8 + size + (size % 2)
  }
  return new Int16Array()
}
