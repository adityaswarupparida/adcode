// The bash tool. Runs a command in the working directory, bounded by a timeout
// and an output cap.

import { z } from "zod"
import { defineTool } from "../tool"

const TIMEOUT_MS = 120_000
const MAX_OUTPUT_CHARS = 30_000

export const bash = defineTool({
  name: "bash",
  description: "Run a bash command in the working directory and return its combined output.",
  input: z.object({ command: z.string().min(1) }),
  read_only: false,
  concurrency_safe: false,
  async run(input, ctx) {
    // Abort on either the caller's interrupt or the timeout, whichever fires first.
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const proc = Bun.spawn(["bash", "-c", input.command], {
      cwd: ctx.cwd,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.any([ctx.signal, timeout]),
    })

    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const code = await proc.exited

    if (timeout.aborted) return { output: `timed out after ${TIMEOUT_MS}ms`, is_error: true }

    const combined = [stdout, stderr].filter(Boolean).join("\n")
    const output = combined.length > MAX_OUTPUT_CHARS ? `${combined.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]` : combined
    return { output: output || `(no output, exit ${code})`, is_error: code !== 0 }
  },
})
