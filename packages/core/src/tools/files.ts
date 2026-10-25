// File tools: read, write, edit. Writes and edits require a prior read of the
// file and re-check that it hasn't changed since, so the agent never clobbers a
// change it hasn't seen.

import { existsSync, statSync } from "node:fs"
import { z } from "zod"
import { diffDisplay } from "../diff"
import { confine } from "../paths"
import { defineTool, type ToolContext, type ToolResult } from "../tool"

const MAX_OUTPUT_CHARS = 100_000

export const read = defineTool({
  name: "read",
  description:
    "Read a file in the working directory, optionally a range of lines. Output is line-numbered as `N→text`; the number is a display aid, not part of the file.",
  input: z.object({
    path: z.string(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).optional(),
  }),
  read_only: true,
  concurrency_safe: true,
  async run(input, ctx) {
    const abs = confine(ctx.cwd, input.path)
    if (!abs) return outside(input.path)

    if (!existsSync(abs)) return { output: `no such file: ${input.path}`, is_error: true }
    if (statSync(abs).isDirectory()) return { output: `${input.path} is a directory; use glob to list its files`, is_error: true }

    const file = Bun.file(abs)

    const text = await file.text()
    ctx.files.markRead(abs, statSync(abs).mtimeMs)
    if (text === "") return { output: "(empty file)", is_error: false, display: { kind: "read", from: 1, lines: 0, total: 0 } }

    const start = input.offset ?? 0
    const all = text.split("\n")
    const selected = all.slice(start, input.limit ? start + input.limit : undefined)
    const numbered = numberLines(selected, start + 1)
    const output = numbered.length > MAX_OUTPUT_CHARS ? `${numbered.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]` : numbered
    // A trailing newline ends the last line rather than starting another.
    const total = text.endsWith("\n") ? all.length - 1 : all.length
    const lines = Math.max(0, Math.min(selected.length, total - start))
    return { output, is_error: false, display: { kind: "read", from: start + 1, lines, total } }
  },
})

// The `12→` prefix lets the model cite and target lines, but it is display only:
// it must be stripped before the text is used as an edit's old_string.
function numberLines(lines: string[], firstLine: number): string {
  const width = String(firstLine + lines.length - 1).length
  return lines.map((line, index) => `${String(firstLine + index).padStart(width)}→${line}`).join("\n")
}

export const write = defineTool({
  name: "write",
  description: "Write a file in the working directory, creating it or overwriting it.",
  input: z.object({ path: z.string(), content: z.string() }),
  read_only: false,
  concurrency_safe: false,
  edits_files: true,
  async run(input, ctx) {
    const abs = confine(ctx.cwd, input.path)
    if (!abs) return outside(input.path)

    const exists = existsSync(abs)
    if (exists) {
      const stale = requireFresh(abs, input.path, ctx)
      if (stale) return stale
    }
    const before = exists ? await Bun.file(abs).text() : ""
    await Bun.write(abs, input.content)
    ctx.files.markRead(abs, statSync(abs).mtimeMs)
    return {
      output: `wrote ${input.path} (${input.content.length} chars)`,
      is_error: false,
      display: diffDisplay(input.path, before, input.content),
    }
  },
})

export const edit = defineTool({
  name: "edit",
  description:
    "Replace an exact string in a file. old_string must match the file exactly — do not include the `N→` line-number prefixes that read shows. Fails if the string is missing, or not unique unless replace_all is set.",
  input: z.object({
    path: z.string(),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  read_only: false,
  concurrency_safe: false,
  edits_files: true,
  async run(input, ctx) {
    const abs = confine(ctx.cwd, input.path)
    if (!abs) return outside(input.path)
    if (!existsSync(abs)) return { output: `no such file: ${input.path}`, is_error: true }

    const stale = requireFresh(abs, input.path, ctx)
    if (stale) return stale

    const content = await Bun.file(abs).text()
    const count = content.split(input.old_string).length - 1
    if (count === 0) return { output: `string not found in ${input.path}`, is_error: true }
    if (count > 1 && !input.replace_all) {
      return { output: `string is not unique in ${input.path} (${count} matches); add context or set replace_all`, is_error: true }
    }
    const next = input.replace_all
      ? content.replaceAll(input.old_string, input.new_string)
      : content.replace(input.old_string, input.new_string)

    // Re-check just before writing, closing the window since the read and the
    // permission prompt.
    const stillStale = requireFresh(abs, input.path, ctx)
    if (stillStale) return stillStale

    await Bun.write(abs, next)
    ctx.files.markRead(abs, statSync(abs).mtimeMs)
    return {
      output: `edited ${input.path} (${count} replacement${count > 1 ? "s" : ""})`,
      is_error: false,
      display: diffDisplay(input.path, content, next),
    }
  },
})

function outside(path: string): ToolResult {
  return { output: `path is outside the working directory: ${path}`, is_error: true }
}

// Require that the file was read this session and hasn't changed since.
function requireFresh(abs: string, path: string, ctx: ToolContext): ToolResult | undefined {
  const readAt = ctx.files.readMtime(abs)
  if (readAt === undefined) return { output: `read ${path} before writing to it`, is_error: true }
  if (statSync(abs).mtimeMs > readAt) return { output: `${path} changed since it was read; read it again`, is_error: true }
  return undefined
}
