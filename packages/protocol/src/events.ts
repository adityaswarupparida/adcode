import type { ToolDisplay } from "./display"
import type { Message } from "./message"

// "stuck" means the model kept repeating the same tool calls and was stopped.
export type TurnReason = "completed" | "aborted" | "max_turns" | "stuck" | "error"

/**
 * What the engine emits as a turn runs. A renderer displays a turn from these
 * alone, knowing nothing about providers, tools, or storage.
 */
export type EngineEvent =
  | { type: "turn_start"; turn: number }
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; output: string; is_error: boolean; display?: ToolDisplay }
  | { type: "usage"; usage: Usage }
  | { type: "message"; message: Message }
  | { type: "permission"; tool: string; verdict: "allow" | "deny"; reason?: string }
  | { type: "notice"; text: string }
  | { type: "error"; kind: string; message: string }
  | { type: "turn_end"; reason: TurnReason; error?: string; duration_ms: number; tokens: number }

// Token counts for one model request, as the backend reported them. Input counts
// exclude cached tokens, which are split out into reads and writes.
export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
}

/** Why a turn ended. Mirrors the final `turn_end` event. */
export type TurnResult = { reason: TurnReason; error?: string }
