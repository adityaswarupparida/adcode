// Markdown as something worth hearing. Code, tables and diffs are useless read
// aloud, so only the prose is kept.

import { marked, type MarkedToken, type Token } from "marked"

// Empty when there is nothing to say, e.g. the markdown is all code.
export function spokenProse(markdown: string): string {
  return prose(known(marked.lexer(markdown)))
    .join(" ")
    .replace(/\p{Extended_Pictographic}/gu, "")
    // Emphasis cut in half by a sentence split leaves stray asterisks, never meant aloud.
    .replace(/\*+/g, "")
    .replace(/\s+/g, " ")
    .replace(/ ([.,!?;:])/g, "$1")
    .trim()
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

// Each block ends a sentence, so list items and headings get a pause between them. A
// piece already ending in punctuation, like a clause spoken ahead of its sentence, keeps it.
function sentence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  return /[.!?:;,—]$/.test(trimmed) ? trimmed : `${trimmed}.`
}
