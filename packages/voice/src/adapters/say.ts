// Text to speech with macOS's built-in `say`, which needs no download.

import type { PreflightResult } from "@adcode/core"
import type { Speaker } from "../voice"

// Words per minute; `say` defaults to about 175, slow for summaries a developer skims.
const DEFAULT_RATE = 200

export function createSaySpeaker(options: { voice?: string; rate?: number } = {}): Speaker {
  const voice = options.voice ? ["-v", options.voice] : []
  return {
    async preflight(): Promise<PreflightResult> {
      if (process.platform === "darwin" && Bun.which("say")) return { ok: true }
      return { ok: false, message: "voice replies use macOS's `say`, which isn't available on this system" }
    },

    async speak(text, signal) {
      // The text goes in on stdin, so one starting with "-" can't be read as a flag.
      const proc = Bun.spawn(["say", ...voice, "-r", String(options.rate ?? DEFAULT_RATE), "-f", "-"], {
        stdin: new TextEncoder().encode(text),
        stdout: "ignore",
        stderr: "ignore",
        signal,
      })
      await proc.exited
    },
  }
}
