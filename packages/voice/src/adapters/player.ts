// Speech through a command-line player that reads raw PCM on stdin. One process plays
// a whole stretch of speech, so sentences follow each other without a restart between.

import type { PreflightResult } from "@adcode/core"
import { SPEECH_SAMPLE_RATE, type Player, type Playback } from "../voice"

// A clip's `play` resolves this long before the clip ends, so the next one is written in time.
const LEAD_SECONDS = 0.1
// Players stop for good once their input runs dry, so silence is written whenever less
// than this much audio is waiting, as long as the playback is open.
const MIN_BUFFERED_SECONDS = 0.15
const SILENCE = new Int16Array(SPEECH_SAMPLE_RATE / 10)
const FILL_INTERVAL_MS = 20

const SILENT: Playback = { play: async () => {}, close: async () => {} }

export function createCommandPlayer(): Player {
  return {
    async preflight(): Promise<PreflightResult> {
      if (playCommand()) return { ok: true }
      return { ok: false, message: "voice replies need ffmpeg, sox, paplay or aplay to play audio" }
    },

    open(signal) {
      const command = playCommand()
      if (!command || signal.aborted) return SILENT
      const proc = Bun.spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
      const opened = performance.now()
      const state = { written_seconds: 0, ended: false }
      const buffered = () => state.written_seconds - (performance.now() - opened) / 1000
      const write = (samples: Int16Array) => {
        if (state.ended || signal.aborted) return
        proc.stdin.write(samples)
        void proc.stdin.flush()
        state.written_seconds += samples.length / SPEECH_SAMPLE_RATE
      }
      const fill = setInterval(() => buffered() < MIN_BUFFERED_SECONDS && write(SILENCE), FILL_INTERVAL_MS)
      const end = () => {
        clearInterval(fill)
        state.ended = true
      }
      // A cut-off has to be immediate, and ffmpeg ignores SIGTERM while it waits for input.
      signal.addEventListener("abort", () => {
        end()
        proc.kill("SIGKILL")
      })
      void proc.exited.then(end)

      return {
        async play(samples) {
          write(samples)
          await sleep((buffered() - LEAD_SECONDS) * 1000, signal)
        },
        async close() {
          if (!state.ended) {
            end()
            void proc.stdin.end()
          }
          await proc.exited
        },
      }
    },
  }
}

// Each reads 24 kHz mono signed 16-bit little-endian PCM from stdin and exits once it ends.
function playCommand(): string[] | undefined {
  const rate = String(SPEECH_SAMPLE_RATE)
  if (process.platform === "darwin" && Bun.which("ffmpeg")) {
    return ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", rate, "-ac", "1", "-i", "-", "-f", "audiotoolbox", "-"]
  }
  if (Bun.which("paplay")) return ["paplay", "--raw", "--format=s16le", `--rate=${rate}`, "--channels=1"]
  if (Bun.which("aplay")) return ["aplay", "-q", "-t", "raw", "-f", "S16_LE", "-r", rate, "-c", "1"]
  if (Bun.which("play")) return ["play", "-q", "-t", "raw", "-r", rate, "-e", "signed-integer", "-b", "16", "-c", "1", "-L", "-"]
  if (Bun.which("ffplay")) {
    return ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", "-f", "s16le", "-ar", rate, "-ch_layout", "mono", "-i", "-"]
  }
  return undefined
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}
