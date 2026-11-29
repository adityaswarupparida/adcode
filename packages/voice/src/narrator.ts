// The part of a streaming reply that is said aloud, one segment (the text before a tool
// call, or the final answer) at a time. In voice mode the model writes what it says in a
// <say> block, which is spoken whole; a segment without one falls back to its opening
// prose, up to the first heading, list, code block, table or bold label.

import { spokenProse } from "./speakable"

export const SAY_OPEN = "<say>"
export const SAY_CLOSE = "</say>"

// About forty seconds of speech, for an opening without a <say> block. One that runs
// longer is cut after the last sentence that fits, and says so.
const MAX_OPENING_CHARS = 600
export const MORE_ON_SCREEN = "There's more on screen."
// A piece may end at a clause, but only after this many words, since fewer sound clipped.
const MIN_CLAUSE_WORDS = 4

const FENCE = /^(```|~~~)/
// A bold label like "**Narrator:**" starts a section of details, as a heading would.
const BLOCK = /^(#|\||>|[-*+]\s|\d+[.)]\s|\*\*[^*]+(:\*\*|\*\*:))/
const LIST_ITEM = /^([-*+]|\d+[.)])\s/
// A line starting like this may yet turn out to be a fence, table, list or heading.
const MAYBE_BLOCK = /^[#|>`~\-*+\d]/

export type Narrator = {
  feed(markdown: string): void
  // Ends a segment, speaking whatever is left of what it says.
  flush(): void
}

/**
 * Speaks a segment in pieces as it streams, each ending at a clause or a sentence, so
 * speech starts soon and never waits for a long sentence to finish.
 */
export function createNarrator(onChunk: (text: string) => void): Narrator {
  let chosen: Narrator | undefined
  // The segment's first characters, until they show whether it opens with a <say> block.
  let head = ""
  const choose = () => {
    chosen = head.trimStart().startsWith(SAY_OPEN) ? createSayBlocks(onChunk) : createOpeningProse(onChunk)
    chosen.feed(head)
    head = ""
  }
  return {
    feed(markdown) {
      if (chosen) return chosen.feed(markdown)
      head += markdown
      if (!SAY_OPEN.startsWith(head.trimStart())) choose()
    },
    flush() {
      if (!chosen && head) choose()
      chosen?.flush()
      chosen = undefined
      head = ""
    },
  }
}

// The text inside <say> blocks, all of it; the rest of the segment is only shown.
function createSayBlocks(onChunk: (text: string) => void): Narrator {
  let inside = false
  let text = ""
  const speak = (markdown: string) => {
    const prose = spokenProse(markdown)
    if (!prose) return
    onChunk(prose)
  }
  return {
    feed(markdown) {
      text += markdown
      for (;;) {
        if (!inside) {
          const start = text.indexOf(SAY_OPEN)
          if (start < 0) {
            text = text.slice(text.length - partialTag(text, SAY_OPEN))
            return
          }
          text = text.slice(start + SAY_OPEN.length)
          inside = true
        }
        const close = text.indexOf(SAY_CLOSE)
        if (close >= 0) {
          speak(text.slice(0, close))
          text = text.slice(close + SAY_CLOSE.length)
          inside = false
          continue
        }
        // A closing tag split across two pieces of the stream mustn't be spoken.
        const ready = text.slice(0, text.length - partialTag(text, SAY_CLOSE))
        const end = chunkEnd(ready)
        if (end === 0) return
        speak(ready.slice(0, end))
        text = text.slice(end)
      }
    },
    flush() {
      if (inside) speak(text)
      inside = false
      text = ""
    },
  }
}

/**
 * A reply without its <say> tags, for display, so what was said aloud reads as the
 * reply's opening. A tag still streaming in at the end is hidden too.
 */
export function withoutSayTags(markdown: string): string {
  return markdown.replace(/<\/?say>/g, "").replace(/<\/?(s(a(y)?)?)?$/, "")
}

// How many characters at the end of `text` could be the start of `tag`.
function partialTag(text: string, tag: string): number {
  for (let length = Math.min(text.length, tag.length - 1); length > 0; length--) {
    if (tag.startsWith(text.slice(-length))) return length
  }
  return 0
}

function createOpeningProse(onChunk: (text: string) => void): Narrator {
  const fresh = () => ({
    phase: "before" as "before" | "opening" | "after",
    fenced: false,
    // Complete lines of the opening not yet spoken, and the line still streaming.
    opening: "",
    partial: "",
    // Part of the streaming line was spoken, so the rest of it is prose whatever it starts with.
    partial_spoken: false,
    last_spoken: "",
    // The opening so far ends in a colon, a lead-in like "Here's what changed:", so a
    // list that follows is spoken as part of it.
    introduced: false,
    listing: false,
    spoken_chars: 0,
  })
  let state = fresh()

  const speak = (markdown: string) => {
    const prose = spokenProse(markdown)
    if (!prose) return
    if (state.spoken_chars + prose.length > MAX_OPENING_CHARS) {
      const fitting = sentencesWithin(prose, MAX_OPENING_CHARS - state.spoken_chars)
      if (fitting) onChunk(fitting)
      onChunk(MORE_ON_SCREEN)
      state.phase = "after"
      return
    }
    // Counting the space that joins it to the piece before.
    state.spoken_chars += prose.length + 1
    onChunk(prose)
  }

  const endOpening = () => {
    if (state.phase !== "opening") return
    speak(state.opening)
    state.opening = ""
    state.phase = "after"
  }

  const line = (text: string, continued: boolean) => {
    const trimmed = text.trim()
    if (!continued && FENCE.test(trimmed)) {
      state.fenced = !state.fenced
      return endOpening()
    }
    if (state.fenced || state.phase === "after") return
    if (continued) return addProse(trimmed)
    if (!trimmed) {
      if (state.listing) return endOpening()
      state.opening += "\n\n"
      return
    }
    if (LIST_ITEM.test(trimmed) && (state.introduced || state.listing)) {
      // Markdown only reads the item as a list item once it starts a block of its own.
      if (!state.listing) state.opening += "\n\n"
      state.listing = true
      state.introduced = false
      state.opening += `${trimmed}\n`
      return
    }
    if (BLOCK.test(trimmed) || state.listing) return endOpening()
    addProse(trimmed)
  }

  const addProse = (trimmed: string) => {
    state.phase = "opening"
    state.opening += `${trimmed} `
    // An empty rest of a line means all of it was spoken already.
    state.introduced = (trimmed || state.last_spoken).trimEnd().endsWith(":")
  }

  const speakReady = () => {
    for (;;) {
      if (state.phase === "after" || state.fenced) return
      const partialIsProse = state.partial_spoken || (state.partial.trim() !== "" && !MAYBE_BLOCK.test(state.partial.trimStart()))
      if (partialIsProse) state.phase = "opening"
      const text = state.opening + (partialIsProse ? state.partial : "")
      const end = chunkEnd(text)
      if (end === 0) return
      state.last_spoken = text.slice(0, end)
      speak(state.last_spoken)
      if (end <= state.opening.length) {
        state.opening = state.opening.slice(end)
        continue
      }
      state.partial = state.partial.slice(end - state.opening.length)
      state.opening = ""
      state.partial_spoken = true
    }
  }

  return {
    feed(markdown) {
      state.partial += markdown
      for (let end = state.partial.indexOf("\n"); end >= 0; end = state.partial.indexOf("\n")) {
        line(state.partial.slice(0, end), state.partial_spoken)
        state.partial = state.partial.slice(end + 1)
        state.partial_spoken = false
      }
      speakReady()
    },

    flush() {
      if (state.partial) line(state.partial, state.partial_spoken)
      endOpening()
      state = fresh()
    },
  }
}

// Just past the first clause or sentence end, or 0 if there is none yet.
function chunkEnd(text: string): number {
  const sentence = text.match(/[.!?](?=\s)/)
  const clause = [...text.matchAll(/[,;:—](?=\s)/g)]
    .map((match) => (match.index ?? 0) + 1)
    .find((end) => text.slice(0, end).trim().split(/\s+/).length >= MIN_CLAUSE_WORDS)
  const end = Math.min(sentence?.index === undefined ? Infinity : sentence.index + 1, clause ?? Infinity)
  return Number.isFinite(end) ? end : 0
}

// The leading whole sentences of `prose` that fit in `limit` characters.
function sentencesWithin(prose: string, limit: number): string {
  let fitting = ""
  for (const sentence of prose.split(/(?<=[.!?])\s+/)) {
    const next = fitting ? `${fitting} ${sentence}` : sentence
    if (next.length > limit) break
    fitting = next
  }
  return fitting
}
