// Search tools: glob (match file names) and grep (match file contents). Both are
// read-only and safe to run in parallel.

import { join } from "node:path"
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
    return { output: matches.length ? matches.join("\n") : "(no matches)", is_error: false }
  },
})

export const grep = defineTool({
  name: "grep",
  description: "Search file contents for a regular expression, relative to the working directory.",
  input: z.object({ pattern: z.string(), path: z.string().optional(), glob: z.string().optional() }),
  read_only: true,
  concurrency_safe: true,
  async run(input, ctx) {
    const base = confine(ctx.cwd, input.path ?? ".")
    if (!base) return outside(input.path ?? ".")

    const regex = safeRegex(input.pattern)
    if (!regex) return { output: `invalid regex: ${input.pattern}`, is_error: true }

    const results: string[] = []
    for await (const rel of new Bun.Glob(input.glob ?? "**/*").scan({ cwd: base, onlyFiles: true })) {
      if (results.length >= MAX_MATCHES) break
      const text = await Bun.file(join(base, rel)).text().catch(() => "")
      for (const [index, line] of text.split("\n").entries()) {
        if (!regex.test(line)) continue
        results.push(`${rel}:${index + 1}:${line}`)
        if (results.length >= MAX_MATCHES) break
      }
    }
    return { output: results.length ? results.join("\n") : "(no matches)", is_error: false }
  },
})

function outside(path: string): ToolResult {
  return { output: `path is outside the working directory: ${path}`, is_error: true }
}

function safeRegex(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern)
  } catch {
    return undefined
  }
}
