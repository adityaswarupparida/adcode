// What of a streaming reply is said aloud: its <say> block, or else the prose it opens
// with, in pieces that start as soon as they can, however the stream splits them.

import { test, expect } from "bun:test"
import { createNarrator, MORE_ON_SCREEN, withoutSayTags } from "../src/narrator"

function narrate() {
  const chunks: string[] = []
  const narrator = createNarrator((chunk) => chunks.push(chunk))
  return { chunks, narrator }
}

test("the first chunk ends at a clause, so speech starts before the sentence is done", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("Found the bug in it,")
  expect(chunks).toEqual([])
  narrator.feed(" the retry")
  expect(chunks).toEqual(["Found the bug in it,"])
  narrator.feed(" wasn't waiting. I fixed")
  expect(chunks).toEqual(["Found the bug in it,", "the retry wasn't waiting."])
  narrator.feed(" it.")
  narrator.flush()
  expect(chunks).toEqual(["Found the bug in it,", "the retry wasn't waiting.", "I fixed it."])
})

test("a clause of only a few words doesn't make a chunk of its own", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("Yes, that works. ")
  expect(chunks).toEqual(["Yes, that works."])
})

test("the prose at the start is spoken across paragraphs, up to the first heading or list", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("All tests pass. Here's what's underway.\n\nThe voice now")
  narrator.feed(" streams its audio.\n\n## Details\nThe player keeps a buffer.\n")
  narrator.flush()
  expect(chunks.join(" ")).toBe("All tests pass. Here's what's underway. The voice now streams its audio.")
})

test("a bold label starts the details, like a heading", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("Four areas changed.\n\n**Narrator rewrite:** it speaks the opening.\n")
  narrator.flush()
  expect(chunks).toEqual(["Four areas changed."])
})

test("headings, code and tables before the opening are skipped, and a list ends it", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("## Fixed\n``")
  narrator.feed("`ts\nconst a = 1. b = 2\n```\n| file | lines |\n|---|---|\n")
  narrator.feed("The retry waits now.\n- loop.ts\n- tests\n")
  narrator.flush()
  expect(chunks).toEqual(["The retry waits now."])
})

test("an opening that runs long is cut after the last sentence that fits, and says so", () => {
  const { chunks, narrator } = narrate()
  narrator.feed(Array.from({ length: 50 }, (_, index) => `Sentence number ${index} is here.`).join(" "))
  narrator.flush()
  expect(chunks.at(-1)).toBe(MORE_ON_SCREEN)
  const spoken = chunks.slice(0, -1).join(" ")
  expect(spoken.length).toBeLessThanOrEqual(600)
  expect(spoken.endsWith("is here.")).toBe(true)
})

test("a lead-in ending in a colon carries the opening into the list after it", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("Two things changed:\n- the player streams audio\n- Kokoro trims its silence\n\nMore details here.")
  narrator.flush()
  expect(chunks.join(" ")).toBe("Two things changed: the player streams audio. Kokoro trims its silence.")
})

test("each segment has an opening of its own", () => {
  const { chunks, narrator } = narrate()
  narrator.feed("Let me check the loop.\n- one\n")
  narrator.flush()
  narrator.feed("The loop is fine.")
  narrator.flush()
  expect(chunks).toEqual(["Let me check the loop.", "The loop is fine."])
})

test("a <say> block is spoken whole, however the stream splits its tags, and the rest is only shown", () => {
  const { chunks, narrator } = narrate()
  for (const piece of ["<sa", "y>Done, the retry waits now. Tests pass. I also", " tidied the loop.</s", "ay>\n\n## Details\nThe loop now waits. More text."]) {
    narrator.feed(piece)
  }
  narrator.flush()
  expect(chunks.join(" ")).toBe("Done, the retry waits now. Tests pass. I also tidied the loop.")
})

test("a <say> block has no length limit, since the model chose to say it", () => {
  const { chunks, narrator } = narrate()
  narrator.feed(`<say>${Array.from({ length: 50 }, (_, index) => `Sentence ${index} is here.`).join(" ")}</say>`)
  narrator.flush()
  expect(chunks.join(" ").length).toBeGreaterThan(600)
  expect(chunks).not.toContain(MORE_ON_SCREEN)
})

test("on screen, the <say> tags disappear, even one still streaming in", () => {
  expect(withoutSayTags("<say>Done.</say>\n\nDetails.")).toBe("Done.\n\nDetails.")
  expect(withoutSayTags("<say>Done, the re")).toBe("Done, the re")
  expect(withoutSayTags("<sa")).toBe("")
  expect(withoutSayTags("Done.</s")).toBe("Done.")
})
