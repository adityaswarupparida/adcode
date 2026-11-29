// Text to speech with Kokoro-82M (Apache 2.0), run locally on the CPU in a child
// process. The model downloads once, about 330 MB, into ~/.adcode/voice/kokoro.

import { fileURLToPath } from "node:url"
import type { Subprocess } from "bun"
import type { PreflightResult } from "@adcode/core"
import type { Speaker } from "../voice"
import type { KokoroJob, KokoroMessage, KokoroReply } from "./kokoro-process"
import { playCommand, playWav } from "./player"

export const DEFAULT_KOKORO_VOICE = "af_heart"

const PROCESS_SCRIPT = fileURLToPath(new URL("./kokoro-process.ts", import.meta.url))

export function createKokoroSpeaker(voice: string = DEFAULT_KOKORO_VOICE): Speaker {
  const waiting = new Map<number, (reply: KokoroReply) => void>()
  let child: Subprocess | undefined
  let nextId = 0

  // Started on first use. Its output is ignored, since anything it printed would
  // land in the middle of the TUI; replies come back over IPC.
  const start = () => {
    const started = Bun.spawn([process.execPath, PROCESS_SCRIPT], {
      stdio: ["ignore", "ignore", "ignore"],
      serialization: "advanced",
      ipc: (reply: KokoroReply) => {
        waiting.get(reply.id)?.(reply)
        waiting.delete(reply.id)
      },
      // A crashed process fails what it was doing, and the next request starts a new one.
      onExit: (_process, code) => {
        child = undefined
        waiting.forEach((resolve, id) => resolve({ id, error: `the Kokoro process exited with code ${code}` }))
        waiting.clear()
      },
    })
    // An idle Kokoro mustn't keep adcode running after the user quits.
    started.unref()
    return started
  }

  const ask = (job: KokoroJob) =>
    new Promise<KokoroReply>((resolve) => {
      child ??= start()
      const message: KokoroMessage = { id: nextId++, voice, job }
      waiting.set(message.id, resolve)
      child.send(message)
    })

  return {
    async preflight(): Promise<PreflightResult> {
      if (!playCommand()) return { ok: false, message: "voice replies need an audio player such as afplay, paplay or ffplay" }
      const reply = await ask({ kind: "load" })
      return reply.error ? { ok: false, message: `could not load the Kokoro voice: ${reply.error}` } : { ok: true }
    },

    async synthesize(text) {
      const reply = await ask({ kind: "synthesize", text })
      if (!reply.wav) throw new Error(reply.error ?? "Kokoro returned no audio")
      return reply.wav
    },

    play: playWav,
  }
}
