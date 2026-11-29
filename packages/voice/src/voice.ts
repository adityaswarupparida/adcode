// Voice as a session controller client: what the microphone hears becomes a message,
// and what the model chose to say aloud is spoken while the rest streams on screen.

import type { PreflightResult, SessionController } from "@adcode/core"
import type { SessionEvent } from "@adcode/protocol"
import { createUtteranceDetector, FRAME_BYTES, type DetectorOptions } from "./audio"
import { interruptionIntent, isEcho } from "./interruption"
import { createNarrator, SAY_CLOSE, SAY_OPEN } from "./narrator"
import { spokenAnswer, spokenQuestion } from "./permission"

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

// The rate of speech between a Speaker and a Player, mono 16-bit; it is Kokoro's own.
export const SPEECH_SAMPLE_RATE = 24_000

/** Text to speech: the text spoken, as SPEECH_SAMPLE_RATE samples. */
export type Speaker = {
  preflight(): Promise<PreflightResult>
  synthesize(text: string): Promise<Int16Array>
}

/**
 * Where speech is heard. `open` starts one stretch of speech, cut off if `signal`
 * aborts: clips passed to `play` follow each other without a gap, and `play` resolves
 * just before its clip ends so the next can follow. `close` resolves once all of it
 * has been heard.
 */
export type Player = {
  preflight(): Promise<PreflightResult>
  open(signal: AbortSignal): Playback
}

export type Playback = {
  play(samples: Int16Array): Promise<void>
  close(): Promise<void>
}

// "starting" covers the checks and model loading; "hearing" means speech is under way;
// "transcribing" that a phrase is being turned into text.
export type VoiceState = "off" | "starting" | "listening" | "hearing" | "transcribing" | "speaking"

// A caption is the words of the current stretch of speech heard so far, paced by their
// length since the player doesn't report progress; it is empty once the speech ends.
export type VoiceEvent =
  | { type: "state"; state: VoiceState }
  | { type: "caption"; text: string }
  | { type: "error"; message: string }

export type VoiceParams = {
  controller: SessionController
  microphone: Microphone
  transcriber: Transcriber
  speaker: Speaker
  player: Player
  // Whether speech plays on headphones, which the microphone can't hear; then it stays on
  // while Ade talks, so the user can interrupt by talking. Without this check, the
  // microphone is off whenever Ade talks.
  headphones?: () => Promise<boolean>
  detector?: DetectorOptions
}

/**
 * Hands-free use of a session. A reply waits while the user is mid-phrase, so it never
 * talks over them. On headphones the user can talk over it: it stops at once, then
 * carries on after "go on", ends after "stop", or gives way to what they said. On
 * speakers the microphone is ignored while a reply plays, so Ade's own voice never
 * becomes a message. A permission ask is asked aloud, and a spoken "yes", "always" or
 * "no" answers it.
 */
export type Voice = {
  // False, with an error event naming what is missing, if a piece isn't installed. A
  // stop while starting also makes it false, with no error.
  start(): Promise<boolean>
  stop(): void
  // Cuts off the reply being read aloud and keeps the rest of that turn quiet; listening
  // carries on. False if nothing was playing.
  hush(): boolean
  // Only on headphones, where the microphone can stay on while Ade talks.
  interruptible(): boolean
  state(): VoiceState
  subscribe(listener: (event: VoiceEvent) => void): () => void
}

// Asks the model to write what it says aloud apart from what it shows, since a reply
// written for the screen sounds like a document read out.
export const SPOKEN_REPLY_INSTRUCTIONS = `The user is talking with you by voice, so you speak to them as well as write. Put what you say aloud in ${SAY_OPEN}...${SAY_CLOSE} at the start of each reply, written for the ear: plain spoken sentences, the way you would talk to a colleague sitting next to you, with no code, file paths, markdown or lists. Say as much as the moment needs: a sentence or two after routine work, more when they asked you to explain something, and a question when you need their input. Before using a tool, a short note like ${SAY_OPEN}Let me check the tests.${SAY_CLOSE} keeps them in the loop. Everything after the block is only shown on screen, so put code, diffs, lists and details there, without repeating what you said.`

// Played the moment a phrase is understood, the way a person answers before thinking.
const ACKNOWLEDGEMENTS = ["Okay.", "Sure.", "Got it.", "Alright."]
// A clip waiting its turn takes in the pieces after it, but only up to half again the
// length of the clip before it: Kokoro takes about half a clip's length to make it, so
// a clip that size is ready before the one ahead finishes playing.
const MIN_CLIP_CHARS = 40
const CLIP_GROWTH = 1.5
// How long the last words stay on screen once the speech ends.
const CAPTION_LINGER_MS = 1500
// Headphones go on and off, so whether they're in is checked again at most this often,
// as speech starts.
const HEADPHONE_CHECK_MS = 10_000
const FAILURE_CUE = "Something went wrong. The error is on screen."
const DONE_CUE = "Done. The details are on screen."

// The text before one tool call, or the final answer. `step` is set once a tool call
// follows it; `spoken` once any of it was sent to be said.
type Segment = { step: boolean; spoken: boolean }

// One thing to say. Its text can grow to `max_chars` until its synthesis starts; `ask`
// is the permission ask it puts, which makes it moot once that ask is answered.
type Clip = {
  text: string
  segment?: Segment
  ask?: string
  max_chars: number
  started: boolean
  dropped: boolean
  audio: Promise<Int16Array | undefined>
}

export function createVoice(params: VoiceParams): Voice {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const detector = createUtteranceDetector(params.detector)
  const flags = { on: false, starting: false, hearing: false, transcribing: 0 }
  let state: VoiceState = "off"
  let capture: AbortController | undefined
  let unsubscribe: (() => void) | undefined
  let removeInstructions: (() => void) | undefined
  let leftover = new Uint8Array(0)
  let transcriptions = Promise.resolve()
  let segment: Segment = { step: false, spoken: false }
  // Permission asks waiting for an answer, oldest first.
  const asks: string[] = []
  const headphones = { on: false, checked_at: 0 }
  const speech = {
    // Clips in speaking order, the one playing excluded.
    queue: [] as Clip[],
    // The clip made last in this stretch of speech, which sets how far the next may grow.
    newest: undefined as Clip | undefined,
    // Clips are synthesized one at a time, each as soon as the one before is done, so
    // the next is usually ready before the one playing ends.
    synthesis: Promise.resolve() as Promise<unknown>,
    // True from the first clip until the queue runs dry, waits for synthesis included.
    active: false,
    playback: undefined as AbortController | undefined,
    // Bumped by hush, so audio synthesized before it is thrown away.
    generation: 0,
    // Set by hush for the rest of the turn; a new message clears it.
    quiet: false,
    // Whether the microphone stays on during this stretch of speech.
    interruptible: false,
    // Stopped by the user talking over it; what's left waits until their phrase is understood.
    paused: false,
    // What the last stretch said, to tell Ade's own voice leaking into the microphone from the user's.
    recent: "",
    acknowledgements: [] as { text: string; samples: Int16Array }[],
    // Everything this stretch of speech has said, and the timers revealing the clip playing.
    said: "",
    caption: "",
    caption_timers: [] as ReturnType<typeof setTimeout>[],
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

  // Drops what is left to say and keeps the rest of the turn quiet.
  const silence = () => {
    speech.generation += 1
    speech.queue.length = 0
    speech.playback?.abort()
    speech.paused = false
    speech.quiet = true
  }

  const hush = () => {
    if (!speech.active && !speech.paused) return false
    silence()
    if (speech.active) finishSpeaking()
    return true
  }

  const pause = () => {
    if (!speech.active || speech.paused) return
    speech.paused = true
    speech.playback?.abort()
  }

  const resume = () => {
    speech.paused = false
    void speakQueue()
  }

  const checkHeadphones = () => {
    const check = params.headphones
    if (!check || performance.now() - headphones.checked_at < HEADPHONE_CHECK_MS) return
    headphones.checked_at = performance.now()
    void check()
      .then((on) => (headphones.on = on))
      .catch(() => undefined)
  }

  const setCaption = (text: string) => {
    if (text === speech.caption) return
    speech.caption = text
    emit({ type: "caption", text })
  }

  const stopCaptionTimers = () => speech.caption_timers.splice(0).forEach((timer) => clearTimeout(timer))

  // A clip's words appear as they're heard, each after a share of the clip's length in
  // proportion to the characters before it.
  const caption = (text: string, seconds: number) => {
    stopCaptionTimers()
    if (speech.said) setCaption(speech.said)
    const before = speech.said ? `${speech.said} ` : ""
    speech.said = `${before}${text}`
    const words = text.split(/\s+/).filter(Boolean)
    let offset = 0
    words.forEach((word, index) => {
      const delay = (offset / text.length) * seconds * 1000
      offset += word.length + 1
      const shown = `${before}${words.slice(0, index + 1).join(" ")}`
      speech.caption_timers.push(setTimeout(() => setCaption(shown), delay))
    })
  }

  const finishSpeaking = () => {
    speech.active = false
    speech.playback = undefined
    speech.newest = undefined
    stopCaptionTimers()
    if (speech.said) setCaption(speech.said)
    speech.recent = speech.said
    speech.said = ""
    speech.caption_timers.push(setTimeout(() => setCaption(""), CAPTION_LINGER_MS))
    // A microphone kept off during playback half-heard only the speaker, if anything.
    if (!speech.interruptible) {
      detector.reset()
      leftover = new Uint8Array(0)
    }
    refresh()
  }

  // `always` speaks even after a hush, for cues the user must hear.
  const say = (text: string, options: { from?: Segment; ask?: string; always?: boolean } = {}) => {
    const { from, ask, always = false } = options
    if (!flags.on || (speech.quiet && !always)) return
    // A step's note not yet started is stale once there's something newer to say, so
    // speech keeps up with the work instead of trailing it.
    speech.queue = speech.queue.filter((clip) => {
      if (clip.segment?.step) clip.dropped = true
      return !clip.dropped
    })
    // While synthesis is busy, pieces of one segment gather into one clip, which sounds
    // like one thought rather than lines read one by one.
    const last = speech.queue.at(-1)
    if (from && last?.segment === from && !last.started && last.text.length + text.length < last.max_chars) {
      last.text += ` ${text}`
      return
    }
    const generation = speech.generation
    const max_chars = Math.max(MIN_CLIP_CHARS, CLIP_GROWTH * (speech.newest?.text.length ?? 0))
    const clip: Clip = { text, segment: from, ask, max_chars, started: false, dropped: false, audio: Promise.resolve(undefined) }
    speech.newest = clip
    clip.audio = speech.synthesis.then(() => {
      clip.started = true
      if (clip.dropped || generation !== speech.generation) return undefined
      return params.speaker.synthesize(clip.text).catch(() => undefined)
    })
    speech.synthesis = clip.audio
    speech.queue.push(clip)
    void speakQueue()
  }

  const acknowledge = () => {
    const acknowledgement = speech.acknowledgements.shift()
    if (!acknowledgement) return
    speech.acknowledgements.push(acknowledgement)
    const { text, samples } = acknowledgement
    // Ahead of anything queued, since it answers what was just said.
    speech.queue.unshift({ text, max_chars: 0, started: true, dropped: false, audio: Promise.resolve(samples) })
    void speakQueue()
  }

  // Made once, after the speaker is ready, so each plays without a wait.
  const prepareAcknowledgements = () => {
    if (speech.acknowledgements.length > 0) return
    for (const phrase of ACKNOWLEDGEMENTS) {
      speech.synthesis = speech.synthesis.then(async () => {
        const samples = await params.speaker.synthesize(phrase).catch(() => undefined)
        if (samples?.length) speech.acknowledgements.push({ text: phrase, samples })
      })
    }
  }

  const speakQueue = async () => {
    if (speech.active || speech.paused || flags.hearing || speech.queue.length === 0) return
    speech.active = true
    speech.interruptible = headphones.on
    checkHeadphones()
    refresh()
    const generation = speech.generation
    const abort = (speech.playback = new AbortController())
    let playback: Playback | undefined
    for (let next = speech.queue.shift(); next; next = speech.queue.shift()) {
      const samples = await next.audio
      if (generation !== speech.generation) return
      if (!samples?.length) continue
      // Opened once there's audio, so waiting for the first clip isn't spent playing silence.
      playback ??= params.player.open(abort.signal)
      caption(next.text, samples.length / SPEECH_SAMPLE_RATE)
      await playback.play(samples).catch(() => undefined)
      if (generation !== speech.generation) return
      // Paused by the user talking: the clip they cut off is heard again, whole, on resuming.
      if (abort.signal.aborted) {
        speech.queue.unshift(next)
        break
      }
    }
    await playback?.close().catch(() => undefined)
    if (generation !== speech.generation) return
    finishSpeaking()
    // A clip queued while the last one played out gets its own stretch.
    void speakQueue()
  }

  const narrator = createNarrator((text) => {
    segment.spoken = true
    say(text, { from: segment })
  })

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
      const text = result.ok ? result.text : ""
      if (speech.paused && !interruptionTakesOver(text)) return
      if (!result.ok) return emit({ type: "error", message: `could not transcribe: ${result.message}` })
      if (!text) return
      acknowledge()
      // While an ask is open, a short yes or no answers it; anything else is a message.
      const ask = asks[0]
      const answer = ask ? spokenAnswer(text) : undefined
      if (ask && answer) return params.controller.resolvePermission(ask, answer)
      params.controller.send(text)
    })
  }

  // What the user said over Ade either settles the pause itself (false) or is a message
  // or an answer to handle as usual (true), with the old speech dropped unless it's an answer.
  const interruptionTakesOver = (text: string) => {
    const intent = interruptionIntent(text)
    if (!text || intent === "resume" || isEcho(text, speech.recent)) {
      resume()
      return false
    }
    if (intent === "stop") {
      silence()
      return false
    }
    if (asks[0] && spokenAnswer(text)) {
      resume()
      return true
    }
    silence()
    return true
  }

  const onAudio = (chunk: Uint8Array, signal: AbortSignal) => {
    if (speech.active && !speech.interruptible) return
    const bytes = new Uint8Array(leftover.length + chunk.length)
    bytes.set(leftover)
    bytes.set(chunk, leftover.length)
    const whole = bytes.length - (bytes.length % FRAME_BYTES)
    leftover = bytes.slice(whole)
    for (let offset = 0; offset < whole; offset += FRAME_BYTES) {
      // slice copies into a fresh buffer, which keeps the samples 2-byte aligned.
      const event = detector.push(new Int16Array(bytes.slice(offset, offset + FRAME_BYTES).buffer))
      if (event?.type === "start") {
        flags.hearing = true
        pause()
      }
      if (event?.type === "discard") {
        flags.hearing = false
        // A cough or a click isn't worth waiting on.
        if (speech.paused) resume()
      }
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
        segment = { step: false, spoken: false }
        return
      case "text":
        narrator.feed(event.text)
        return
      case "tool_use":
        narrator.flush()
        segment.step = true
        segment = { step: false, spoken: false }
        return
      case "permission_request":
        asks.push(event.id)
        say(spokenQuestion(event.tool, event.input), { ask: event.id, always: true })
        return
      // Answered on the keyboard or by voice, an ask not yet put aloud no longer needs to be.
      case "permission_resolved": {
        const index = asks.indexOf(event.id)
        if (index >= 0) asks.splice(index, 1)
        speech.queue = speech.queue.filter((clip) => {
          if (clip.ask === event.id) clip.dropped = true
          return !clip.dropped
        })
        return
      }
      case "turn_end":
        // An interrupted turn stops talking and drops what it hadn't said yet.
        if (event.reason === "aborted") hush()
        narrator.flush()
        if (event.reason === "error") say(FAILURE_CUE, { always: true })
        if (event.reason === "completed" && !segment.spoken) say(DONE_CUE)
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
    // Asks resolved while voice was off never reach it, so none can be trusted as open.
    asks.length = 0
    removeInstructions?.()
    removeInstructions = undefined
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
      const [checks, onHeadphones] = await Promise.all([
        Promise.all([params.microphone.preflight(), params.transcriber.preflight(), params.speaker.preflight(), params.player.preflight()]),
        params.headphones?.().catch(() => false) ?? false,
      ])
      headphones.on = onHeadphones
      headphones.checked_at = performance.now()
      if (!flags.starting) return false
      flags.starting = false
      const problems = checks.flatMap((check) => (check.ok ? [] : [check.message]))
      if (problems.length > 0) {
        refresh()
        emit({ type: "error", message: problems.join("\n") })
        return false
      }
      flags.on = true
      prepareAcknowledgements()
      const abort = (capture = new AbortController())
      unsubscribe = params.controller.subscribe(onSessionEvent)
      removeInstructions = params.controller.instruct(SPOKEN_REPLY_INSTRUCTIONS)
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

    interruptible() {
      return headphones.on
    },

    state() {
      return state
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
