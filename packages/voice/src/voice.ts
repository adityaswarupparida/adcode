// Voice as a session controller client: what the microphone hears becomes a
// message, and each finished reply is read aloud. It runs alongside the TUI.

import type { PreflightResult, SessionController } from "@adcode/core"
import type { SessionEvent } from "@adcode/protocol"
import { createUtteranceDetector, FRAME_BYTES, type DetectorOptions } from "./audio"
import { speakableText } from "./speakable"

/**
 * The microphone as raw audio: 16 kHz mono signed 16-bit little-endian PCM, in
 * chunks of any size. `capture` resolves once `signal` aborts (with undefined) or
 * the device stops on its own (with why).
 */
export type Microphone = {
  preflight(): Promise<PreflightResult>
  capture(signal: AbortSignal, onAudio: (chunk: Uint8Array) => void): Promise<string | undefined>
}

export type TranscribeResult = { ok: true; text: string } | { ok: false; message: string }

/** Speech to text. Empty text means nothing intelligible was said. */
export type Transcriber = {
  preflight(): Promise<PreflightResult>
  transcribe(audio: Int16Array, signal: AbortSignal): Promise<TranscribeResult>
}

/** Text to speech. `speak` resolves when playback ends or `signal` cuts it off. */
export type Speaker = {
  preflight(): Promise<PreflightResult>
  speak(text: string, signal: AbortSignal): Promise<void>
}

// "starting" covers the checks and model loading; "hearing" means speech is under way;
// "transcribing" that a phrase is being turned into text.
export type VoiceState = "off" | "starting" | "listening" | "hearing" | "transcribing" | "speaking"

export type VoiceEvent = { type: "state"; state: VoiceState } | { type: "error"; message: string }

export type VoiceParams = {
  controller: SessionController
  microphone: Microphone
  transcriber: Transcriber
  speaker: Speaker
  detector?: DetectorOptions
}

/**
 * Hands-free use of a session. The microphone is ignored while a reply plays, so
 * the speaker's own voice never becomes a message.
 */
export type Voice = {
  // False, with an error event naming what is missing, if a piece isn't installed. A
  // stop while starting also makes it false, with no error.
  start(): Promise<boolean>
  stop(): void
  // Cuts off the reply being read aloud; listening carries on. False if nothing was playing.
  hush(): boolean
  state(): VoiceState
  subscribe(listener: (event: VoiceEvent) => void): () => void
}

const PERMISSION_CUE = "I need your permission to continue."
const FAILURE_CUE = "Something went wrong. The error is on screen."

export function createVoice(params: VoiceParams): Voice {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const detector = createUtteranceDetector(params.detector)
  const flags = { on: false, starting: false, hearing: false, transcribing: 0 }
  let state: VoiceState = "off"
  let capture: AbortController | undefined
  let playback: AbortController | undefined
  let unsubscribe: (() => void) | undefined
  let leftover = new Uint8Array(0)
  let transcriptions = Promise.resolve()
  // The reply's text since its last tool call: the final answer, not the narration before each step.
  let reply = ""

  const emit = (event: VoiceEvent) => listeners.forEach((listener) => listener(event))
  const refresh = () => {
    const next: VoiceState = !flags.on
      ? flags.starting
        ? "starting"
        : "off"
      : playback
        ? "speaking"
        : flags.transcribing > 0
          ? "transcribing"
          : flags.hearing
            ? "hearing"
            : "listening"
    if (next === state) return
    state = next
    emit({ type: "state", state })
  }

  const hush = () => {
    if (!playback) return false
    playback.abort()
    playback = undefined
    refresh()
    return true
  }

  const speak = async (text: string) => {
    if (!text) return
    hush()
    const abort = (playback = new AbortController())
    flags.hearing = false
    refresh()
    await params.speaker.speak(text, abort.signal).catch(() => undefined)
    if (playback !== abort) return
    playback = undefined
    // Whatever the microphone half-heard during playback was the speaker itself.
    detector.reset()
    leftover = new Uint8Array(0)
    refresh()
  }

  const transcribe = (audio: Int16Array, signal: AbortSignal) => {
    flags.transcribing += 1
    refresh()
    transcriptions = transcriptions.then(async () => {
      // A throw would break the chain and silence every later phrase, so it becomes a result.
      const result = await params.transcriber
        .transcribe(audio, signal)
        .catch((error: unknown): TranscribeResult => ({ ok: false, message: String(error) }))
      flags.transcribing -= 1
      refresh()
      if (signal.aborted) return
      if (!result.ok) return emit({ type: "error", message: `could not transcribe: ${result.message}` })
      if (result.text) params.controller.send(result.text)
    })
  }

  const onAudio = (chunk: Uint8Array, signal: AbortSignal) => {
    if (playback) return
    const bytes = new Uint8Array(leftover.length + chunk.length)
    bytes.set(leftover)
    bytes.set(chunk, leftover.length)
    const whole = bytes.length - (bytes.length % FRAME_BYTES)
    leftover = bytes.slice(whole)
    for (let offset = 0; offset < whole; offset += FRAME_BYTES) {
      // slice copies into a fresh buffer, which keeps the samples 2-byte aligned.
      const event = detector.push(new Int16Array(bytes.slice(offset, offset + FRAME_BYTES).buffer))
      if (event?.type === "start") flags.hearing = true
      if (event?.type === "discard") flags.hearing = false
      if (event?.type === "end") {
        flags.hearing = false
        transcribe(event.audio, signal)
      }
    }
    refresh()
  }

  const onSessionEvent = (event: SessionEvent) => {
    switch (event.type) {
      // A new message, spoken or typed, makes the reply still playing old news.
      case "user":
        reply = ""
        hush()
        return
      case "text":
        reply += event.text
        return
      case "tool_use":
        reply = ""
        return
      case "permission_request":
        void speak(PERMISSION_CUE)
        return
      case "turn_end":
        if (event.reason === "completed") void speak(speakableText(reply))
        if (event.reason === "error") void speak(FAILURE_CUE)
        reply = ""
        return
    }
  }

  const stop = () => {
    flags.starting = false
    if (!flags.on) return refresh()
    flags.on = false
    flags.hearing = false
    capture?.abort()
    capture = undefined
    unsubscribe?.()
    unsubscribe = undefined
    detector.reset()
    leftover = new Uint8Array(0)
    hush()
    refresh()
  }

  return {
    async start() {
      if (flags.on || flags.starting) return flags.on
      flags.starting = true
      refresh()
      const checks = await Promise.all([params.microphone.preflight(), params.transcriber.preflight(), params.speaker.preflight()])
      if (!flags.starting) return false
      flags.starting = false
      const problems = checks.flatMap((check) => (check.ok ? [] : [check.message]))
      if (problems.length > 0) {
        refresh()
        emit({ type: "error", message: problems.join("\n") })
        return false
      }
      flags.on = true
      const abort = (capture = new AbortController())
      unsubscribe = params.controller.subscribe(onSessionEvent)
      refresh()
      void params.microphone
        .capture(abort.signal, (chunk) => onAudio(chunk, abort.signal))
        .catch((error: unknown) => String(error))
        .then((failure) => {
          if (!failure || abort.signal.aborted) return
          emit({ type: "error", message: failure })
          stop()
        })
      return true
    },

    stop,
    hush,

    state() {
      return state
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
