// What gets read aloud: the prose of a reply, without code or markup.

import { test, expect } from "bun:test"
import { cleanTranscript } from "../src/adapters/whisper"
import { spokenProse } from "../src/speakable"

test("markup, code blocks and tables are dropped, and lists become sentences", () => {
  const reply = [
    "## Fixed",
    "The retry now **waits** before trying again ✅.",
    "```ts\nawait sleep(backoff)\n```",
    "| file | change |\n|---|---|\n| loop.ts | +3 |",
    "- tests pass\n- typecheck is clean",
  ].join("\n\n")
  expect(spokenProse(reply)).toBe("Fixed. The retry now waits before trying again. tests pass. typecheck is clean.")
})

test("a path in inline code is read as its file name", () => {
  expect(spokenProse("Changed `packages/core/src/loop.ts` and `bun test`.")).toBe("Changed loop.ts and bun test.")
})

test("links are read as their text", () => {
  expect(spokenProse("See [the docs](https://example.com) & retry.")).toBe("See the docs & retry.")
})

test("markdown that is all code has nothing to say", () => {
  expect(spokenProse("```ts\nconst x = 1\n```")).toBe("")
})

test("stray asterisks from emphasis split mid-sentence aren't read", () => {
  expect(spokenProse("**Note.")).toBe("Note.")
})

test("whisper's non-speech markers are removed, leaving nothing for silence", () => {
  expect(cleanTranscript(" [BLANK_AUDIO]\n")).toBe("")
  expect(cleanTranscript("(wind blowing) *cough*")).toBe("")
  expect(cleanTranscript(" Run the tests. [MUSIC]\n")).toBe("Run the tests.")
})
