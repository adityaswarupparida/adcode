// A reply as something worth hearing. Code, tables and diffs are useless read
// aloud, so only the prose is kept, and long replies are cut short.

import { marked, type MarkedToken, type Token } from "marked"

const MAX_SPOKEN_CHARS = 600

// Empty when there is nothing to say. A reply that is all code still gets a short
// line, so the listener knows the turn finished.
export function speakableText(markdown: string): string {
  const text = prose(known(marked.lexer(markdown)))
    .join(" ")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .replace(/ ([.,!?;:])/g, "$1")
    .trim()
  if (!text) return markdown.trim() ? "Done. The details are on screen." : ""
  return shorten(text)
}

// The lexer only emits these types unless extensions are registered, and none are.
function known(tokens: Token[] | undefined): MarkedToken[] {
  return (tokens ?? []) as MarkedToken[]
}

function prose(tokens: MarkedToken[]): string[] {
  return tokens.flatMap((token): string[] => {
    switch (token.type) {
      case "heading":
      case "paragraph":
        return [sentence(inline(known(token.tokens)))]
      case "text":
        return [sentence(token.tokens ? inline(known(token.tokens)) : token.text)]
      case "list":
        return token.items.flatMap((item) => prose(known(item.tokens)))
      case "blockquote":
        return prose(known(token.tokens))
      default:
        return []
    }
  })
}

function inline(tokens: MarkedToken[]): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "text":
          return token.tokens ? inline(known(token.tokens)) : token.text
        case "escape":
          return token.text
        case "strong":
        case "em":
        case "del":
        case "link":
          return inline(known(token.tokens))
        case "codespan":
          return spokenCode(token.text)
        case "br":
          return " "
        default:
          return ""
      }
    })
    .join("")
}

// A path is read as its file name: "loop.ts", not "packages slash core slash…".
function spokenCode(code: string): string {
  if (!code.includes("/") || /\s/.test(code)) return code
  return code.split("/").filter(Boolean).at(-1) ?? code
}

// Each block ends a sentence, so list items and headings get a pause between them.
function sentence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  return /[.!?:;]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

// Cut at the last sentence that fits, or the last word if no sentence does.
function shorten(text: string): string {
  if (text.length <= MAX_SPOKEN_CHARS) return text
  const head = text.slice(0, MAX_SPOKEN_CHARS)
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "))
  const kept = end > MAX_SPOKEN_CHARS / 3 ? head.slice(0, end + 1) : `${head.slice(0, head.lastIndexOf(" "))}…`
  return `${kept} The rest is on screen.`
}
