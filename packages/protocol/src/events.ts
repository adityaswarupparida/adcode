// The events the engine emits as a turn runs.

import type { Message } from "./message"

export type TurnReason = "completed" | "aborted" | "max_turns" | "error"

/**
 * A typed event emitted by the engine. A renderer consumes these to display a
 * turn without knowing anything about providers, tools, or storage.
 */
export type EngineEvent =
  | { type: "turn_start"; turn: number }
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; output: string; is_error: boolean }
  | { type: "message"; message: Message }
  | { type: "permission"; tool: string; verdict: "allow" | "deny"; reason?: string }
  | { type: "notice"; text: string }
  | { type: "error"; kind: string; message: string }
  | { type: "turn_end"; reason: TurnReason; error?: string; duration_ms: number; tokens: number }

/** Why a turn ended. Mirrors the final `turn_end` event. */
export type TurnResult = { reason: TurnReason; error?: string }
