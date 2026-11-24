import type { PreflightResult } from "@adcode/core"
import type { Speaker } from "../voice"

// The first speaker whose preflight passes, tried in order. Until a preflight passes,
// `speak` says nothing.
export function firstAvailableSpeaker(speakers: Speaker[]): Speaker {
  let chosen: Speaker | undefined
  return {
    async preflight(): Promise<PreflightResult> {
      const problems: string[] = []
      for (const speaker of speakers) {
        const check = await speaker.preflight()
        if (check.ok) {
          chosen = speaker
          return check
        }
        problems.push(check.message)
      }
      return { ok: false, message: problems.join("\n") }
    },

    async speak(text, signal) {
      await chosen?.speak(text, signal)
    },
  }
}
