// The microphone through a recording command: sox's `rec` where installed, else
// ffmpeg. Either streams raw PCM to stdout until it is killed.

import type { PreflightResult } from "@adcode/core"
import { SAMPLE_RATE } from "../audio"
import type { Microphone } from "../voice"

const MISSING = "voice needs sox or ffmpeg to record the microphone: brew install sox"
// macOS grants the microphone to the terminal app, not to adcode, so that's where it must be allowed.
const PERMISSION_HINT = "If macOS blocked it, allow your terminal under System Settings › Privacy & Security › Microphone."

export function createCommandMicrophone(): Microphone {
  return {
    async preflight(): Promise<PreflightResult> {
      return recordCommand() ? { ok: true } : { ok: false, message: MISSING }
    },

    async capture(signal, onAudio) {
      const command = recordCommand()
      if (!command) return MISSING
      const proc = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal })
      const stderr = new Response(proc.stderr).text()
      for await (const chunk of proc.stdout) onAudio(chunk)
      const code = await proc.exited
      if (signal.aborted) return undefined
      const reason = (await stderr).trim().split("\n").at(-1) || `exit code ${code}`
      return `the microphone stopped: ${reason}. ${PERMISSION_HINT}`
    },
  }
}

// The system default input device, as 16 kHz mono signed 16-bit little-endian PCM.
function recordCommand(): string[] | undefined {
  const rate = String(SAMPLE_RATE)
  if (Bun.which("rec")) return ["rec", "-q", "-t", "raw", "-r", rate, "-c", "1", "-b", "16", "-e", "signed-integer", "-L", "-"]
  if (!Bun.which("ffmpeg")) return undefined
  const input = process.platform === "darwin" ? ["-f", "avfoundation", "-i", ":default"] : ["-f", "pulse", "-i", "default"]
  return ["ffmpeg", "-hide_banner", "-loglevel", "error", ...input, "-ac", "1", "-ar", rate, "-f", "s16le", "-"]
}
