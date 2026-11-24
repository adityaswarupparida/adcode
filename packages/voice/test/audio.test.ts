// Turning a stream of microphone frames into whole phrases, and phrases into WAV.

import { test, expect } from "bun:test"
import { createUtteranceDetector, encodeWav, FRAME_MS, FRAME_SAMPLES, type UtteranceEvent } from "../src/audio"

const speech = () => new Int16Array(FRAME_SAMPLES).map((_, index) => (index % 2 === 0 ? 6000 : -6000))
const silence = () => new Int16Array(FRAME_SAMPLES)
const frames = (make: () => Int16Array, ms: number) => Array.from({ length: Math.ceil(ms / FRAME_MS) }, make)

function feed(detector: ReturnType<typeof createUtteranceDetector>, input: Int16Array[]): UtteranceEvent[] {
  return input.flatMap((frame) => detector.push(frame) ?? [])
}

test("speech followed by a pause comes out as one utterance, pre-roll included", () => {
  const events = feed(createUtteranceDetector(), [...frames(silence, 600), ...frames(speech, 900), ...frames(silence, 1000)])
  expect(events.map((event) => event.type)).toEqual(["start", "end"])
  const end = events[1]
  if (end?.type !== "end") throw new Error("expected an utterance")
  // Starts with the silence just before the onset and runs through the closing pause.
  expect(end.audio[0]).toBe(0)
  expect(end.audio.length).toBeGreaterThan(((900 + 900) / 1000) * 16_000)
})

test("a short pause mid-sentence doesn't end the utterance", () => {
  const events = feed(createUtteranceDetector(), [
    ...frames(speech, 600),
    ...frames(silence, 400),
    ...frames(speech, 600),
    ...frames(silence, 1000),
  ])
  expect(events.map((event) => event.type)).toEqual(["start", "end"])
})

test("a burst too short to be words is discarded", () => {
  const events = feed(createUtteranceDetector(), [...frames(speech, 120), ...frames(silence, 1000)])
  expect(events.map((event) => event.type)).toEqual(["start", "discard"])
})

test("a single loud frame doesn't start anything", () => {
  expect(feed(createUtteranceDetector(), [speech(), ...frames(silence, 1000)])).toEqual([])
})

test("steady background noise raises the bar instead of reading as speech", () => {
  const hum = () => new Int16Array(FRAME_SAMPLES).fill(800)
  const detector = createUtteranceDetector()
  // The first moments of a new noise can trigger; once learned, it doesn't.
  feed(detector, frames(hum, 5000))
  expect(feed(detector, frames(hum, 3000))).toEqual([])
  expect(feed(detector, [...frames(speech, 600), ...frames(hum, 1000)]).map((event) => event.type)).toEqual(["start", "end"])
})

test("reset drops a half-heard utterance", () => {
  const detector = createUtteranceDetector()
  feed(detector, frames(speech, 600))
  detector.reset()
  expect(feed(detector, frames(silence, 1000))).toEqual([])
})

test("a WAV file is a 44-byte header and the samples little-endian", () => {
  const wav = encodeWav(new Int16Array([1, -2]))
  const view = new DataView(wav.buffer)
  expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF")
  expect(new TextDecoder().decode(wav.slice(8, 16))).toBe("WAVEfmt ")
  expect(view.getUint32(24, true)).toBe(16_000)
  expect(view.getUint32(40, true)).toBe(4)
  expect([view.getInt16(44, true), view.getInt16(46, true)]).toEqual([1, -2])
})
