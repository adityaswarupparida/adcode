// A streaming reply as sentences to speak. Each is emitted as soon as it is
// complete, so speech starts while the model is still writing.

import { spokenProse } from "./speakable"

// Per segment (the text before a tool call, or the final answer), so narration
// can't use up what the answer gets.
const MAX_SEGMENT_CHARS = 600
export const REST_ON_SCREEN = "The rest is on screen."

export type Narrator = {
  feed(markdown: string): void
  // Ends a segment, speaking whatever is left of it.
  flush(): void
}

export function createNarrator(onSentence: (sentence: string) => void): Narrator {
  let pending = ""
  let fenced = false
  let spoken = 0
  let capped = false

  const say = (markdown: string) => {
    for (const sentence of sentences(spokenProse(markdown))) {
      if (capped) return
      if (spoken + sentence.length > MAX_SEGMENT_CHARS) {
        capped = true
        return onSentence(REST_ON_SCREEN)
      }
      spoken += sentence.length
      onSentence(sentence)
    }
  }

  // Fences and table rows are recognized line by line, since that's how markdown marks them.
  const line = (text: string) => {
    const trimmed = text.trim()
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced
      return
    }
    if (!fenced && !trimmed.startsWith("|")) say(trimmed)
  }

  return {
    feed(markdown) {
      pending += markdown
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        line(pending.slice(0, end))
        pending = pending.slice(end + 1)
      }
      // A line that might become a fence or a table row waits until it's whole.
      if (fenced || /^\s*[|`~]/.test(pending)) return
      const end = lastSentenceEnd(pending)
      if (end === 0) return
      say(pending.slice(0, end))
      pending = pending.slice(end)
    },

    flush() {
      if (pending) line(pending)
      pending = ""
      fenced = false
      spoken = 0
      capped = false
    },
  }
}

// Just past the last ".", "!" or "?" followed by a space; 0 if the text has none.
// A list marker like "1. " is not a sentence end.
function lastSentenceEnd(text: string): number {
  const marker = text.match(/^\s*(?:[-*+]|\d+[.)])\s+/)?.[0].length ?? 0
  const last = [...text.slice(marker).matchAll(/[.!?](?=\s)/g)].at(-1)
  return last?.index === undefined ? 0 : marker + last.index + 1
}

function sentences(prose: string): string[] {
  return prose.split(/(?<=[.!?])\s+/).filter(Boolean)
}
