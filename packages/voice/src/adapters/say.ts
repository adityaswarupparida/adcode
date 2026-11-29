// Text to speech with macOS's built-in `say`, which needs no download.

import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PreflightResult } from "@adcode/core"
import type { Speaker } from "../voice"
import { playCommand, playWav } from "./player"

// Words per minute; `say` defaults to about 175, slow for summaries a developer skims.
const DEFAULT_RATE = 200

export function createSaySpeaker(options: { voice?: string; rate?: number } = {}): Speaker {
  const voice = options.voice ? ["-v", options.voice] : []
  return {
    async preflight(): Promise<PreflightResult> {
      if (process.platform === "darwin" && Bun.which("say") && playCommand()) return { ok: true }
      return { ok: false, message: "voice replies use macOS's `say`, which isn't available on this system" }
    },

    async synthesize(text) {
      const path = join(tmpdir(), `adcode-voice-${crypto.randomUUID()}.wav`)
      // The text goes in on stdin, so one starting with "-" can't be read as a flag.
      const proc = Bun.spawn(
        ["say", ...voice, "-r", String(options.rate ?? DEFAULT_RATE), "-o", path, "--data-format=LEI16@22050", "-f", "-"],
        { stdin: new TextEncoder().encode(text), stdout: "ignore", stderr: "ignore" },
      )
      await proc.exited
      const wav = new Uint8Array(await Bun.file(path).arrayBuffer())
      await rm(path, { force: true })
      return wav
    },

    play: playWav,
  }
}
