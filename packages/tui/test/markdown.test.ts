// Markdown as styled lines: markup characters disappear into styles, lists and
// quotes carry their markers as prefixes, and code keeps its text exactly.

import { test, expect } from "bun:test"
import { markdownLines, type Line } from "../src/markdown"

// Each line as its visible text, prefix included.
const plain = (lines: Line[]) => lines.map((line) => [...line.prefix, ...line.spans].map((span) => span.text).join(""))

test("bold, italic and inline code lose their markup and keep their style", () => {
  const [line] = markdownLines("The **controller** owns *one* `loop.ts`")
  expect(plain([line!])).toEqual(["The controller owns one loop.ts"])
  expect(line!.spans.find((span) => span.text === "controller")?.bold).toBe(true)
  expect(line!.spans.find((span) => span.text === "one")?.italic).toBe(true)
  expect(line!.spans.find((span) => span.text === "loop.ts")?.code).toBe(true)
})

test("headings are bold without their hashes", () => {
  const [line] = markdownLines("## Layout")
  expect(plain([line!])).toEqual(["Layout"])
  expect(line!.spans[0]?.bold).toBe(true)
})

test("lists get bullets or numbers, and nested items indent under their parent", () => {
  expect(plain(markdownLines("- one\n  - two\n- three"))).toEqual(["• one", "  • two", "• three"])
  expect(plain(markdownLines("3. a\n4. b"))).toEqual(["3. a", "4. b"])
  expect(plain(markdownLines("- [x] done\n- [ ] todo"))).toEqual(["• ☒ done", "• ☐ todo"])
})

test("a code block keeps its lines exactly behind a gutter", () => {
  const lines = markdownLines("```ts\nconst x = 1\n  indented()\n```")
  expect(plain(lines)).toEqual(["│ const x = 1", "│   indented()"])
  expect(lines.every((line) => line.spans.every((span) => span.code))).toBe(true)
})

test("blank lines between blocks survive, but not at the start or end", () => {
  expect(plain(markdownLines("\n\nfirst\n\nsecond\n\n"))).toEqual(["first", "", "second"])
})

test("quotes, rules, links and escapes", () => {
  expect(plain(markdownLines("> quoted"))).toEqual(["▎ quoted"])
  expect(plain(markdownLines("---"))).toEqual(["───"])
  expect(plain(markdownLines("[docs](https://example.com)"))).toEqual(["docs (https://example.com)"])
  expect(plain(markdownLines("<https://example.com>"))).toEqual(["https://example.com"])
  expect(plain(markdownLines("\\*not bold\\*"))).toEqual(["*not bold*"])
})

test("a table pads its columns and rules off the header", () => {
  expect(plain(markdownLines("| name | size |\n|---|---|\n| loop.ts | 471 |"))).toEqual([
    "name     size",
    "───────  ────",
    "loop.ts  471 ",
  ])
})

test("a table too wide for the terminal becomes a list, one row per item", () => {
  const markdown = "| piece | what it does | where |\n|---|---|---|\n| Static | prints each finished block once into scrollback | tui |"
  expect(plain(markdownLines(markdown, 40))).toEqual([
    "• Static — prints each finished block once into scrollback · where: tui",
  ])
  expect(plain(markdownLines(markdown, 200))[0]).toBe("piece   what it does                                     where")
})
