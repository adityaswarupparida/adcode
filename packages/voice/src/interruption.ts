// What the user meant by talking over Ade: carry on, stop, or neither, in which case
// what they said is a message of its own.

export type Interruption = "resume" | "stop"

// Longer than this, an interruption is something to answer, not a cue.
const MAX_CUE_WORDS = 5
// This share of a phrase's words in what Ade was saying makes it Ade's own voice
// leaking from the headphones into the microphone.
const ECHO_SHARE = 0.6

/**
 * "Go on" and a listener's "mm-hm" or "yeah" resume the speech; "stop", "got it" and
 * "never mind" end it. A stop word anywhere wins, so "okay, stop" stops.
 */
export function interruptionIntent(phrase: string): Interruption | undefined {
  const words = normalize(phrase)
  if (!words || words.split(" ").length > MAX_CUE_WORDS) return undefined
  if (/\b(stop|quiet|shh+|hush|enough|got it|never ?mind)\b/.test(words)) return "stop"
  if (/^(go on|continue|carry on|keep going|sorry|go ahead|m+|mhm+|m+ hm+|uh huh|hmm+|yeah|yep|okay|ok|right|sure|i see|oh)\b/.test(words)) {
    return "resume"
  }
  return undefined
}

// Whether `phrase` is mostly words of `said`, as it is when the microphone hears Ade.
export function isEcho(phrase: string, said: string): boolean {
  const words = normalize(phrase).split(" ").filter(Boolean)
  if (words.length === 0) return false
  const spoken = new Set(normalize(said).split(" "))
  return words.filter((word) => spoken.has(word)).length / words.length >= ECHO_SHARE
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z' ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}
