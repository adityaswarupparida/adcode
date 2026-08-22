// The tool contract and helpers for working with a tool set.

export type ToolSchema = {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export type ToolContext = {
  signal: AbortSignal
  cwd: string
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
 * tool cannot guarantee otherwise. `run` performs the work and may throw — the
 * caller turns that into an error result.
 */
export type Tool = {
  name: string
  description: string
  input_schema: Record<string, unknown>
  read_only: boolean
  concurrency_safe: boolean
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}

export function toSchema(tool: Tool): ToolSchema {
  return { name: tool.name, description: tool.description, input_schema: tool.input_schema }
}

export function findTool(tools: Tool[], name: string) {
  return tools.find((tool) => tool.name === name)
}
