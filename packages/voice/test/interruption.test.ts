// Talking over Ade: what counts as "carry on", what as "stop", what as Ade's own voice
// leaking back, and which headphones let the microphone stay on at all.

import { test, expect } from "bun:test"
import { headphonesInReport } from "../src/adapters/headphones"
import { interruptionIntent, isEcho } from "../src/interruption"

test("go on and a listener's mm-hm resume; stop words stop, wherever they are", () => {
  for (const phrase of ["Go on.", "Sorry, go on", "Mm-hm.", "Yeah", "Okay", "Continue"]) expect(interruptionIntent(phrase)).toBe("resume")
  for (const phrase of ["Stop.", "Okay, stop", "Got it, thanks", "Never mind", "Shh"]) expect(interruptionIntent(phrase)).toBe("stop")
})

test("anything else, or a long phrase, is a message rather than a cue", () => {
  expect(interruptionIntent("What about the tests?")).toBeUndefined()
  expect(interruptionIntent("Yeah but what about the tests in the core package")).toBeUndefined()
})

test("a phrase made mostly of what Ade was saying is its own voice", () => {
  const said = "Here is a long answer about the retry loop."
  expect(isEcho("a long answer about the loop", said)).toBe(true)
  expect(isEcho("what about the tests", said)).toBe(false)
  expect(isEcho("", said)).toBe(false)
})

const report = (name: string, transport: string) => ({
  SPAudioDataType: [
    {
      _items: [
        { _name: "MacBook Air Microphone", coreaudio_default_audio_input_device: "spaudio_yes" },
        { _name: name, coreaudio_default_audio_output_device: "spaudio_yes", coreaudio_device_transport: transport },
      ],
    },
  ],
})

test("wired and Bluetooth headphones count; speakers and screens don't", () => {
  expect(headphonesInReport(report("External Headphones", "coreaudio_device_type_builtin"))).toBe(true)
  expect(headphonesInReport(report("WH-1000XM5", "coreaudio_device_type_bluetooth"))).toBe(true)
  expect(headphonesInReport(report("MacBook Air Speakers", "coreaudio_device_type_builtin"))).toBe(false)
  expect(headphonesInReport(report("JBL Flip Speaker", "coreaudio_device_type_bluetooth"))).toBe(false)
  expect(headphonesInReport(report("LG HDR 4K", "coreaudio_device_type_displayport"))).toBe(false)
  expect(headphonesInReport({})).toBe(false)
})
