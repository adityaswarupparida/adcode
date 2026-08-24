// The tool contract and helpers for defining and working with tools.

import { z } from "zod"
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

export type ToolResult = {
  output: string
  is_error: boolean
}

/**
 * A capability the model can invoke.
 *
 * `read_only` lets the permission layer skip the prompt; `concurrency_safe` lets
 * the scheduler run it in parallel. Both default to the cautious answer when a
 * tool cannot guarantee otherwise. `input` validates the model's arguments; `run`
 * receives the parsed value and may throw — the caller turns that into an error
 * result.
 */
export type Tool = {
  name: string
  description: string
  input: z.ZodType
  read_only: boolean
  concurrency_safe: boolean
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>
}

/**
 * Define a tool from a zod input schema. `run` is typed to the parsed input;
 * invalid arguments become an error result before `run` is reached.
 */
export function defineTool<S extends z.ZodType>(def: {
  name: string
  description: string
  input: S
  read_only: boolean
  concurrency_safe: boolean
  run(input: z.infer<S>, ctx: ToolContext): Promise<ToolResult>
}): Tool {
  return {
    name: def.name,
    description: def.description,
    input: def.input,
    read_only: def.read_only,
    concurrency_safe: def.concurrency_safe,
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
