// What gets read aloud: the prose of a reply, without code or markup.

import { test, expect } from "bun:test"
import { cleanTranscript } from "../src/adapters/whisper"
import { speakableText } from "../src/speakable"

test("markup, code blocks and tables are dropped, and lists become sentences", () => {
  const reply = [
    "## Fixed",
    "The retry now **waits** before trying again ✅.",
    "```ts\nawait sleep(backoff)\n```",
    "| file | change |\n|---|---|\n| loop.ts | +3 |",
    "- tests pass\n- typecheck is clean",
  ].join("\n\n")
  expect(speakableText(reply)).toBe("Fixed. The retry now waits before trying again. tests pass. typecheck is clean.")
})

test("a path in inline code is read as its file name", () => {
  expect(speakableText("Changed `packages/core/src/loop.ts` and `bun test`.")).toBe("Changed loop.ts and bun test.")
})

test("links are read as their text", () => {
  expect(speakableText("See [the docs](https://example.com) & retry.")).toBe("See the docs & retry.")
})

test("a reply that is only code still says the turn finished", () => {
  expect(speakableText("```ts\nconst x = 1\n```")).toBe("Done. The details are on screen.")
  expect(speakableText("")).toBe("")
})

test("a long reply stops at a sentence and points at the screen", () => {
  const spoken = speakableText(Array.from({ length: 40 }, (_, index) => `Sentence number ${index} is here.`).join(" "))
  expect(spoken.length).toBeLessThan(650)
  expect(spoken).toEndWith("is here. The rest is on screen.")
})

test("whisper's non-speech markers are removed, leaving nothing for silence", () => {
  expect(cleanTranscript(" [BLANK_AUDIO]\n")).toBe("")
  expect(cleanTranscript("(wind blowing) *cough*")).toBe("")
  expect(cleanTranscript(" Run the tests. [MUSIC]\n")).toBe("Run the tests.")
})
