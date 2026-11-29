// Streaming markdown into sentences: each is spoken as soon as it's complete, and
// code and tables never are, however the stream splits them.

import { test, expect } from "bun:test"
import { createNarrator, REST_ON_SCREEN } from "../src/narrator"

function narrate(...pieces: string[]) {
  const sentences: string[] = []
  const narrator = createNarrator((sentence) => sentences.push(sentence))
  return { sentences, narrator, feed: () => pieces.forEach((piece) => narrator.feed(piece)) }
}

test("a sentence is emitted once it's complete, before the reply ends", () => {
  const { sentences, narrator } = narrate()
  narrator.feed("I fixed")
  expect(sentences).toEqual([])
  narrator.feed(" the retry. It now")
  expect(sentences).toEqual(["I fixed the retry."])
  narrator.feed(" waits.")
  expect(sentences).toEqual(["I fixed the retry."])
  narrator.flush()
  expect(sentences).toEqual(["I fixed the retry.", "It now waits."])
})

test("code fences are skipped even when the stream splits them", () => {
  const { sentences, narrator, feed } = narrate("Here it is:\n``", "`ts\nconst a = 1. b = 2\n``", "`\nDone.")
  feed()
  narrator.flush()
  expect(sentences).toEqual(["Here it is:", "Done."])
})

test("table rows are skipped and list items read as sentences", () => {
  const { sentences, narrator, feed } = narrate("| file | lines |\n|---|---|\n| loop.ts | 3 |\n", "1. First thing\n- second thing\n")
  feed()
  narrator.flush()
  expect(sentences).toEqual(["First thing.", "second thing."])
})

test("a list marker isn't taken for the end of a sentence", () => {
  const { sentences, narrator } = narrate()
  narrator.feed("1. Run")
  expect(sentences).toEqual([])
  narrator.feed(" the tests. Then")
  expect(sentences).toEqual(["Run the tests."])
})

test("a long segment stops once and points at the screen; the next segment starts fresh", () => {
  const { sentences, narrator } = narrate()
  narrator.feed(Array.from({ length: 40 }, (_, index) => `Sentence number ${index} is here.`).join(" "))
  narrator.flush()
  expect(sentences.at(-1)).toBe(REST_ON_SCREEN)
  expect(sentences.filter((sentence) => sentence === REST_ON_SCREEN)).toHaveLength(1)
  expect(sentences.join(" ").length).toBeLessThan(650)
  narrator.feed("A new step.")
  narrator.flush()
  expect(sentences.at(-1)).toBe("A new step.")
})
