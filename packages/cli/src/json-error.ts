// Find where a JSON document breaks. The runtime's parser says what went wrong but
// not where, so a hand-edited config would fail with no line to fix. This scans
// the text, names the spot, and says the likely mistake in plain words.

export type JsonError = { line: number; column: number; message: string; source_line: string }

const COMMENT = "comments aren't allowed in JSON"

// Thrown internally to unwind the scan at the first problem.
class Problem extends Error {
  constructor(
    readonly offset: number,
    message: string,
  ) {
    super(message)
  }
}

export function findJsonError(text: string): JsonError | undefined {
  let index = 0
  const fail = (message: string, at = index): never => {
    throw new Problem(at, message)
  }

  const skipWhitespace = () => {
    while (index < text.length && " \t\r\n".includes(text[index]!)) index++
  }

  const value = (): void => {
    skipWhitespace()
    const char = text[index]
    if (char === "{") return container("}")
    if (char === "[") return container("]")
    if (char === '"') return string()
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) return number()
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, index)) {
        index += literal.length
        return
      }
    }
    fail(unexpected(char))
  }

  const container =(close: "}" | "]") => {
    const open = index
    index++
    skipWhitespace()
    if (text[index] === close) {
      index++
      return
    }
    while (true) {
      skipWhitespace()
      if (close === "}") key()
      value()
      const end = index
      skipWhitespace()
      const char = text[index]
      if (char === ",") {
        const comma = index
        index++
        skipWhitespace()
        if (text[index] === close) fail(`trailing comma before '${close}' — JSON doesn't allow one`, comma)
        continue
      }
      if (char === close) {
        index++
        return
      }
      if (char === "/") fail(COMMENT)
      if (char === undefined) fail(`the file ends before this '${text[open]}' is closed`, open)
      // The mistake is at the end of the previous entry, not where the next begins.
      fail(`missing ',' after this value`, end)
    }
  }

  const key = () => {
    const char = text[index]
    if (char === '"') string()
    else if (char === "'") fail("keys and strings must use double quotes")
    else if (char !== undefined && /[A-Za-z_$]/.test(char)) fail("keys must be in double quotes")
    else fail(unexpected(char))
    skipWhitespace()
    if (text[index] !== ":") fail("expected ':' after the key")
    index++
  }

  const string = () => {
    const start = index
    index++
    while (index < text.length && text[index] !== "\n") {
      if (text[index] === "\\") index += 2
      else if (text[index] === '"') {
        index++
        return
      } else index++
    }
    fail(`this string is never closed — a missing '"'?`, start)
  }

  const number = () => {
    const pattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
    pattern.lastIndex = index
    if (!pattern.test(text)) fail("not a valid number")
    index = pattern.lastIndex
  }

  try {
    value()
    skipWhitespace()
    // A string then a colon at the top level is an object entry pasted without its
    // object — the outer braces are missing, so point at the start of the file.
    if (text[index] === ":") fail("a key outside any object — is the outer '{' missing?", text.search(/\S/))
    if (index < text.length) fail(text[index] === "/" ? COMMENT : "unexpected content after the end of the document")
    return undefined
  } catch (error) {
    if (!(error instanceof Problem)) throw error
    return locate(text, error.offset, error.message)
  }
}

function unexpected(char: string | undefined): string {
  if (char === undefined) return "the file ends where a value was expected"
  if (char === "/") return COMMENT
  if (char === "'") return "keys and strings must use double quotes"
  if (char === "}" || char === "]") return `expected a value before '${char}'`
  return `unexpected '${char}'`
}

function locate(text: string, offset: number, message: string): JsonError {
  const line_start = text.lastIndexOf("\n", offset - 1) + 1
  const line_end = text.indexOf("\n", offset)
  return {
    line: text.slice(0, offset).split("\n").length,
    column: offset - line_start + 1,
    message,
    source_line: text.slice(line_start, line_end === -1 ? undefined : line_end).replace(/\r$/, ""),
  }
}
