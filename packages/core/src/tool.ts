import { z } from "zod"
import type { ToolDisplay } from "@adcode/protocol"
import type { FileState } from "./file-state"

export type ToolSchema = {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export type ToolContext = {
  signal: AbortSignal
  cwd: string
  files: FileState
}

// `output` is what the model sees; `display` is only for the screen.
export type ToolResult = {
  output: string
  is_error: boolean
  display?: ToolDisplay
}

/**
 * A capability the model can invoke. `read_only` skips the permission prompt and
 * `concurrency_safe` allows parallel runs; set either only when guaranteed.
 * `edits_files` marks a tool that only changes files in the working directory, which
 * an accept-edits permission mode lets through. `run` may throw — the caller turns
 * that into an error result.
 */
export type Tool = {
  name: string
  description: string
  input: z.ZodType
  read_only: boolean
  concurrency_safe: boolean
  edits_files?: boolean
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>
}

// Invalid arguments become an error result before `run` is reached.
export function defineTool<S extends z.ZodType>(def: {
  name: string
  description: string
  input: S
  read_only: boolean
  concurrency_safe: boolean
  edits_files?: boolean
  run(input: z.infer<S>, ctx: ToolContext): Promise<ToolResult>
}): Tool {
  return {
    name: def.name,
    description: def.description,
    input: def.input,
    read_only: def.read_only,
    concurrency_safe: def.concurrency_safe,
    edits_files: def.edits_files,
    async run(input, ctx) {
      const parsed = def.input.safeParse(input)
      if (!parsed.success) {
        return { output: `invalid input: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`, is_error: true }
      }
      return def.run(parsed.data, ctx)
    },
  }
}

export function toSchema(tool: Tool): ToolSchema {
  return { name: tool.name, description: tool.description, input_schema: z.toJSONSchema(tool.input) as Record<string, unknown> }
}

export function findTool(tools: Tool[], name: string) {
  return tools.find((tool) => tool.name === name)
}
