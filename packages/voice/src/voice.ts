// Voice as a session controller client: what the microphone hears becomes a
// message, and replies are read aloud sentence by sentence as they stream in.

import type { PreflightResult, SessionController } from "@adcode/core"
import type { SessionEvent } from "@adcode/protocol"
import { createUtteranceDetector, FRAME_BYTES, type DetectorOptions } from "./audio"
import { createNarrator } from "./narrator"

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

/**
 * Text to speech in two steps, so the next sentence can be synthesized while the
 * current one plays. `synthesize` returns a WAV file's bytes; `play` resolves when
 * playback ends or `signal` cuts it off.
 */
export type Speaker = {
  preflight(): Promise<PreflightResult>
  synthesize(text: string): Promise<Uint8Array>
  play(wav: Uint8Array, signal: AbortSignal): Promise<void>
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
 * the speaker's own voice never becomes a message, and a reply waits while the user
 * is mid-phrase, so it never talks over them.
 */
export type Voice = {
  // False, with an error event naming what is missing, if a piece isn't installed. A
  // stop while starting also makes it false, with no error.
  start(): Promise<boolean>
  stop(): void
  // Cuts off the reply being read aloud and keeps the rest of that turn quiet; listening
  // carries on. False if nothing was playing.
  hush(): boolean
  state(): VoiceState
  subscribe(listener: (event: VoiceEvent) => void): () => void
}

const PERMISSION_CUE = "I need your permission to continue."
const FAILURE_CUE = "Something went wrong. The error is on screen."
const DONE_CUE = "Done. The details are on screen."

export function createVoice(params: VoiceParams): Voice {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const detector = createUtteranceDetector(params.detector)
  const flags = { on: false, starting: false, hearing: false, transcribing: 0 }
  let state: VoiceState = "off"
  let capture: AbortController | undefined
  let unsubscribe: (() => void) | undefined
  let leftover = new Uint8Array(0)
  let transcriptions = Promise.resolve()
  const speech = {
    // Each sentence's audio, in speaking order.
    queue: [] as Promise<Uint8Array | undefined>[],
    // Sentences are synthesized one at a time, each as soon as it's written, so the
    // next is usually ready before the one playing ends.
    synthesis: Promise.resolve() as Promise<unknown>,
    // True from the first sentence until the queue runs dry, gaps for synthesis included.
    active: false,
    playback: undefined as AbortController | undefined,
    // Bumped by hush, so audio synthesized before it is thrown away.
    generation: 0,
    // Set by hush for the rest of the turn; a new message clears it.
    quiet: false,
    // Whether anything was queued this turn, so a silent turn can still say it finished.
    queued: false,
  }

  const emit = (event: VoiceEvent) => listeners.forEach((listener) => listener(event))
  const refresh = () => {
    const next: VoiceState = !flags.on
      ? flags.starting
        ? "starting"
        : "off"
      : speech.active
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
    if (!speech.active) return false
    speech.generation += 1
    speech.queue.length = 0
    speech.playback?.abort()
    speech.quiet = true
    finishSpeaking()
    return true
  }

  const finishSpeaking = () => {
    speech.active = false
    speech.playback = undefined
    // Whatever the microphone half-heard during playback was the speaker itself.
    detector.reset()
    leftover = new Uint8Array(0)
    refresh()
  }

  // `always` speaks even after a hush, for cues the user must hear.
  const enqueue = (text: string, always = false) => {
    if (!flags.on || (speech.quiet && !always)) return
    const generation = speech.generation
    const audio = speech.synthesis.then(() =>
      generation === speech.generation ? params.speaker.synthesize(text).catch(() => undefined) : undefined,
    )
    speech.synthesis = audio
    speech.queue.push(audio)
    speech.queued = true
    void speakQueue()
  }

  const speakQueue = async () => {
    if (speech.active || flags.hearing || speech.queue.length === 0) return
    speech.active = true
    refresh()
    const generation = speech.generation
    for (let next = speech.queue.shift(); next; next = speech.queue.shift()) {
      const wav = await next
      if (generation !== speech.generation) return
      if (!wav) continue
      const abort = (speech.playback = new AbortController())
      await params.speaker.play(wav, abort.signal).catch(() => undefined)
      if (generation !== speech.generation) return
    }
    finishSpeaking()
  }

  const narrator = createNarrator((sentence) => enqueue(sentence))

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
    if (speech.active) return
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
    // Speech held back while the user talked can go now.
    if (!flags.hearing) void speakQueue()
  }

  const onSessionEvent = (event: SessionEvent) => {
    switch (event.type) {
      // A queued message starts its turn while the last reply may still be playing;
      // that reply finishes first, since the user asked for both.
      case "user":
        speech.quiet = false
        speech.queued = false
        return
      case "text":
        narrator.feed(event.text)
        return
      case "tool_use":
        narrator.flush()
        return
      case "permission_request":
        enqueue(PERMISSION_CUE, true)
        return
      case "turn_end":
        // An interrupted turn stops talking and drops what it hadn't said yet.
        if (event.reason === "aborted") hush()
        narrator.flush()
        if (event.reason === "error") enqueue(FAILURE_CUE, true)
        if (event.reason === "completed" && !speech.queued) enqueue(DONE_CUE)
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
