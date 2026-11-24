// Plays a WAV file through the system's command-line player.

import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function playCommand(): string[] | undefined {
  if (process.platform === "darwin" && Bun.which("afplay")) return ["afplay"]
  if (Bun.which("paplay")) return ["paplay"]
  if (Bun.which("aplay")) return ["aplay", "-q"]
  if (Bun.which("ffplay")) return ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet"]
  return undefined
}

// Resolves when playback ends or `signal` stops it. Without a player, nothing plays.
export async function playWav(wav: Uint8Array, signal: AbortSignal): Promise<void> {
  const command = playCommand()
  if (!command || signal.aborted) return
  const path = join(tmpdir(), `adcode-voice-${crypto.randomUUID()}.wav`)
  await Bun.write(path, wav)
  const proc = Bun.spawn([...command, path], { stdin: "ignore", stdout: "ignore", stderr: "ignore", signal })
  await proc.exited
  await rm(path, { force: true })
}
