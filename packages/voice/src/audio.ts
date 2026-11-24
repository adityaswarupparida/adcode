// Microphone audio as utterances: frames of 16 kHz mono 16-bit PCM go in, and
// whole spoken phrases come out once the speaker pauses.

export const SAMPLE_RATE = 16_000
export const FRAME_MS = 30
export const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000
export const FRAME_BYTES = FRAME_SAMPLES * 2

export type UtteranceEvent =
  | { type: "start" }
  | { type: "end"; audio: Int16Array }
  // Speech started but was too short to be words: a cough, a click, a door.
  | { type: "discard" }

// `level` is the quietest frame loudness (RMS, 0–1) that can count as speech; the
// detector raises it above steady background noise on its own.
export type DetectorOptions = { silence_ms: number; min_speech_ms: number; level: number }

export const DEFAULT_DETECTOR: DetectorOptions = { silence_ms: 900, min_speech_ms: 250, level: 0.01 }

// Speech must last this many frames in a row to start an utterance, so a single
// loud frame doesn't.
const ONSET_FRAMES = 3
// Kept from before the onset, so the first syllable isn't clipped.
const PRE_ROLL_FRAMES = 10
const MAX_UTTERANCE_MS = 60_000
// A frame is speech when it is this many times louder than the background.
const NOISE_MARGIN = 3

export type UtteranceDetector = {
  push(frame: Int16Array): UtteranceEvent | undefined
  // Forgets any partial utterance, e.g. after the speaker's own voice played.
  reset(): void
}

export function createUtteranceDetector(options: DetectorOptions = DEFAULT_DETECTOR): UtteranceDetector {
  const before: Int16Array[] = []
  let utterance: Int16Array[] | undefined
  let onset = 0
  let voiced = 0
  let silent = 0
  let noise = options.level / NOISE_MARGIN

  return {
    push(frame) {
      const level = loudness(frame)
      const speech = level > Math.max(options.level, noise * NOISE_MARGIN)
      // The background estimate falls fast and rises slowly, so a steady fan lifts it
      // within a second or two, while the gaps between words keep pulling it back down.
      noise = level < noise ? noise * 0.9 + level * 0.1 : noise * 0.995 + level * 0.005
      if (!utterance) {
        before.push(frame)
        if (before.length > PRE_ROLL_FRAMES) before.shift()
        onset = speech ? onset + 1 : 0
        if (onset < ONSET_FRAMES) return undefined
        utterance = before.splice(0)
        voiced = onset
        silent = 0
        onset = 0
        return { type: "start" }
      }

      utterance.push(frame)
      voiced += speech ? 1 : 0
      silent = speech ? 0 : silent + 1
      const too_long = utterance.length * FRAME_MS >= MAX_UTTERANCE_MS
      if (silent * FRAME_MS < options.silence_ms && !too_long) return undefined
      const frames = utterance
      utterance = undefined
      if (voiced * FRAME_MS < options.min_speech_ms) return { type: "discard" }
      return { type: "end", audio: concat(frames) }
    },

    reset() {
      before.length = 0
      utterance = undefined
      onset = 0
    },
  }
}

// Root mean square of the samples, scaled to 0–1.
export function loudness(frame: Int16Array): number {
  if (frame.length === 0) return 0
  const sum = frame.reduce((total, sample) => total + sample * sample, 0)
  return Math.sqrt(sum / frame.length) / 32768
}

function concat(frames: Int16Array[]): Int16Array {
  const audio = new Int16Array(frames.reduce((total, frame) => total + frame.length, 0))
  frames.reduce((offset, frame) => {
    audio.set(frame, offset)
    return offset + frame.length
  }, 0)
  return audio
}

// A PCM WAV file: the 44-byte RIFF header, then the samples little-endian.
export function encodeWav(samples: Int16Array, sample_rate = SAMPLE_RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, text: string) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)))
  ascii(0, "RIFF")
  view.setUint32(4, 36 + samples.length * 2, true)
  ascii(8, "WAVE")
  ascii(12, "fmt ")
  view.setUint32(16, 16, true)
  // Format 1 is uncompressed PCM, here with one channel.
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sample_rate, true)
  view.setUint32(28, sample_rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, "data")
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, sample, true))
  return bytes
}
