// Markdown as styled lines for a terminal. It only describes styling, so any
// renderer can draw the result; nothing here depends on Ink.

import { marked, type MarkedToken, type Token, type Tokens } from "marked"

export type Style = { bold?: boolean; italic?: boolean; strike?: boolean; underline?: boolean; code?: boolean; dim?: boolean }
export type Span = Style & { text: string }

// `prefix` is drawn once per line and repeated as a hanging indent when the line
// wraps, which keeps list items and quotes aligned.
export type Line = { prefix: Span[]; spans: Span[] }

const BULLET = "• "
const CODE_GUTTER = "│ "
const QUOTE_GUTTER = "▎ "

// `width` is the columns available; a table wider than that is laid out as a list.
export function markdownLines(markdown: string, width = 80): Line[] {
  const lines = blocks(known(marked.lexer(markdown)), width)
  const blank = (line: Line | undefined) => line !== undefined && line.prefix.length === 0 && line.spans.length === 0
  while (blank(lines[0])) lines.shift()
  while (blank(lines.at(-1))) lines.pop()
  return lines
}

// The lexer only emits these types unless extensions are registered, and none are.
function known(tokens: Token[] | undefined): MarkedToken[] {
  return (tokens ?? []) as MarkedToken[]
}

function blocks(tokens: MarkedToken[], width: number): Line[] {
  return tokens.flatMap((token): Line[] => {
    switch (token.type) {
      case "heading":
        return textLines(inline(known(token.tokens), { bold: true }))
      case "paragraph":
        return textLines(inline(known(token.tokens), {}))
      // A tight list item's text carries inline tokens; a bare text block doesn't.
      case "text":
        return textLines(token.tokens ? inline(known(token.tokens), {}) : [{ text: token.text }])
      case "list":
        return token.items.flatMap((item, index) => listItem(item, token.ordered ? `${Number(token.start || 1) + index}. ` : BULLET, width))
      case "code":
        return token.text.split("\n").map((line) => ({ prefix: [{ text: CODE_GUTTER, dim: true }], spans: [{ text: line, code: true }] }))
      case "blockquote":
        return withPrefix(blocks(known(token.tokens), width), [{ text: QUOTE_GUTTER, dim: true }], [{ text: QUOTE_GUTTER, dim: true }], { italic: true })
      case "table":
        return table(token, width)
      case "hr":
        return [{ prefix: [], spans: [{ text: "───", dim: true }] }]
      case "space":
        return [{ prefix: [], spans: [] }]
      case "html":
        return textLines([{ text: token.text.trimEnd() }])
      default:
        return []
    }
  })
}

// The marker goes on the item's first line; its other lines (wrapped text, nested
// lists) indent to line up under the item's text.
function listItem(item: Tokens.ListItem, marker: string, width: number): Line[] {
  const box = item.task ? (item.checked ? "☒ " : "☐ ") : ""
  const lines = blocks(known(item.tokens).filter((token) => token.type !== "checkbox" && token.type !== "space"), width)
  const first = [{ text: marker, dim: marker === BULLET }, ...(box ? [{ text: box }] : [])]
  return withPrefix(lines, first, [{ text: " ".repeat(marker.length + box.length) }])
}

// Prepends `first` to the first line and `rest` to every later one, keeping each
// line's own prefix after it; `style` is laid over the content.
function withPrefix(lines: Line[], first: Span[], rest: Span[], style: Style = {}): Line[] {
  return lines.map((line, index) => ({
    prefix: [...(index === 0 ? first : rest), ...line.prefix],
    spans: line.spans.map((span) => ({ ...style, ...span })),
  }))
}

function inline(tokens: MarkedToken[], style: Style): Span[] {
  return tokens.flatMap((token): Span[] => {
    switch (token.type) {
      case "text":
        return token.tokens ? inline(known(token.tokens), style) : [{ ...style, text: token.text }]
      case "escape":
        return [{ ...style, text: token.text }]
      case "strong":
        return inline(known(token.tokens), { ...style, bold: true })
      case "em":
        return inline(known(token.tokens), { ...style, italic: true })
      case "del":
        return inline(known(token.tokens), { ...style, strike: true })
      case "codespan":
        return [{ ...style, text: token.text, code: true }]
      case "br":
        return [{ text: "\n" }]
      // The address is shown only when it differs from the link's text.
      case "link": {
        const label = inline(known(token.tokens), { ...style, underline: true })
        const shown = label.map((span) => span.text).join("")
        return shown === token.href ? label : [...label, { text: ` (${token.href})`, dim: true }]
      }
      case "image":
        return [{ ...style, text: `[image: ${token.text || token.href}]`, dim: true }]
      case "html":
        return [{ ...style, text: token.text }]
      default:
        return []
    }
  })
}

// "• first cell — second cell", and "header: cell" for any further columns.
function tableAsList(header: Span[][], rows: Span[][][]): Line[] {
  const label = (index: number) => header[index]?.map((span) => span.text).join("") ?? ""
  return rows.map((row) => ({
    prefix: [{ text: BULLET, dim: true }],
    spans: row.flatMap((spans, index): Span[] => {
      if (index === 0) return spans.map((span) => ({ ...span, bold: true }))
      if (index === 1) return [{ text: " — ", dim: true }, ...spans]
      return [{ text: ` · ${label(index)}: `, dim: true }, ...spans]
    }),
  }))
}

// Splits spans on the newlines inside them, so a soft break starts a new line.
function textLines(spans: Span[]): Line[] {
  const lines: Span[][] = [[]]
  for (const span of spans) {
    span.text.split("\n").forEach((part, index) => {
      if (index > 0) lines.push([])
      if (part) lines.at(-1)?.push({ ...span, text: part })
    })
  }
  return lines.map((line) => ({ prefix: [], spans: line }))
}

// Columns padded to their widest cell; the header is bold and underlined by a rule.
// Too wide to fit, each row becomes a list item, since wrapped columns lose alignment.
function table(token: Tokens.Table, available: number): Line[] {
  const cell = (tokens: Token[]) => inline(known(tokens), {})
  const header = token.header.map((column) => cell(column.tokens))
  const rows = token.rows.map((row) => row.map((column) => cell(column.tokens)))
  const width = (spans: Span[]) => spans.reduce((total, span) => total + span.text.length, 0)
  const widths = header.map((column, index) => Math.max(width(column), ...rows.map((row) => width(row[index] ?? []))))
  if (widths.reduce((total, size) => total + size + 2, 0) > available) return tableAsList(header, rows)
  const render = (cells: Span[][], style: Style): Line => ({
    prefix: [],
    spans: cells.flatMap((spans, index) => [
      ...spans.map((span) => ({ ...span, ...style })),
      { text: " ".repeat((widths[index] ?? 0) - width(spans) + (index < cells.length - 1 ? 2 : 0)) },
    ]),
  })
  const rule: Line = { prefix: [], spans: [{ text: widths.map((size) => "─".repeat(size)).join("  "), dim: true }] }
  return [render(header, { bold: true }), rule, ...rows.map((row) => render(row, {}))]
}
