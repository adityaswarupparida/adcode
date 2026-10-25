import { basename, join } from "node:path"
import { z } from "zod"
import { confine } from "../paths"
import { defineTool, type ToolResult } from "../tool"

const MAX_MATCHES = 200

export const glob = defineTool({
  name: "glob",
  description: "Find files matching a glob pattern, relative to the working directory.",
  input: z.object({ pattern: z.string(), path: z.string().optional() }),
  read_only: true,
  concurrency_safe: true,
  async run(input, ctx) {
    const base = confine(ctx.cwd, input.path ?? ".")
    if (!base) return outside(input.path ?? ".")

    const matches: string[] = []
    for await (const file of new Bun.Glob(input.pattern).scan({ cwd: base, onlyFiles: true })) {
      matches.push(file)
      if (matches.length >= MAX_MATCHES) break
    }
    matches.sort()
    return {
      output: matches.length ? matches.join("\n") : "(no matches)",
      is_error: false,
      display: { kind: "found", count: matches.length, unit: "file", capped: matches.length >= MAX_MATCHES },
    }
  },
})

export const grep = defineTool({
  name: "grep",
  description: "Search file contents for a regular expression, relative to the working directory.",
  input: z.object({
    pattern: z.string(),
    path: z.string().optional(),
    glob: z.string().optional(),
    ignore_case: z.boolean().optional(),
    count_only: z.boolean().optional(),
    files_only: z.boolean().optional(),
  }),
  read_only: true,
  concurrency_safe: true,
  async run(input, ctx) {
    const base = confine(ctx.cwd, input.path ?? ".")
    if (!base) return outside(input.path ?? ".")

    const regex = safeRegex(input.pattern, input.ignore_case)
    if (!regex) return { output: `invalid regex: ${input.pattern}`, is_error: true }

    // Match the filter against the bare filename too, so `*.ts` finds .ts files at
    // any depth (like ripgrep's -g), not just in the top directory.
    const filter = input.glob ? new Bun.Glob(input.glob) : undefined
    const results: string[] = []
    const counts: Record<string, number> = {}
    const fileMatches: string[] = []
    for await (const rel of new Bun.Glob("**/*").scan({ cwd: base, onlyFiles: true })) {
      if ((input.files_only ? fileMatches.length : results.length) >= MAX_MATCHES) break
      if (filter && !filter.match(rel) && !filter.match(basename(rel))) continue
      const text = await Bun.file(join(base, rel)).text().catch(() => "")
      for (const [index, line] of text.split("\n").entries()) {
        if (!regex.test(line)) continue
        if (input.files_only) {
          // Only whether the file matches counts, not how often — stop at the first hit.
          fileMatches.push(rel)
          break
        } else if (input.count_only) {
          counts[rel] = (counts[rel] ?? 0) + 1
        } else {
          results.push(`${rel}:${index + 1}:${line}`)
          if (results.length >= MAX_MATCHES) break
        }
      }
    }

    const output = input.files_only
      ? fileMatches
      : input.count_only
        ? Object.entries(counts).map(([path, n]) => `${path}: ${n}`)
        : results
    const count = input.files_only
      ? fileMatches.length
      : input.count_only
        ? Object.values(counts).reduce((total, n) => total + n, 0)
        : results.length
    return {
      output: output.length ? output.join("\n") : "(no matches)",
      is_error: false,
      display: {
        kind: "found",
        count,
        unit: input.files_only ? "file" : "match",
        capped: (input.files_only ? fileMatches.length : results.length) >= MAX_MATCHES,
      },
    }
  },
})

function outside(path: string): ToolResult {
  return { output: `path is outside the working directory: ${path}`, is_error: true }
}

function safeRegex(pattern: string, ignoreCase?: boolean): RegExp | undefined {
  try {
    return new RegExp(pattern, ignoreCase ? "i" : undefined)
  } catch {
    return undefined
  }
}
