import type { ToolDisplay } from "./display"
import type { EngineEvent, Usage } from "./events"
import type { Message } from "./message"

// "ask" prompts for anything that isn't read-only, "accept_edits" also lets file
// edits through, and "full_access" allows everything, bash included.
export const PERMISSION_MODES = ["ask", "accept_edits", "full_access"] as const
export type PermissionMode = (typeof PERMISSION_MODES)[number]

// Paths are relative to the repository root. A binary file counts zero lines.
export type FileChange = { path: string; added: number; removed: number }

// The working tree before and after one user turn, as git tree ids.
export type TurnDiff = { before: string; after: string; files: FileChange[] }

/**
 * What a session controller emits: everything the engine emits during a turn, plus
 * the session-level changes a client needs to stay in sync. Every event is plain
 * JSON, so it can cross a process boundary unchanged.
 */
export type SessionEvent =
  | EngineEvent
  // A session was loaded or cleared; a client replaces its whole view with this.
  | {
      type: "session"
      id: string | undefined
      title: string
      messages: Message[]
      displays: Record<string, ToolDisplay>
      diffs: TurnDiff[]
      usage: Usage
    }
  // The first message of a fresh session created it.
  | { type: "session_created"; id: string; title: string }
  | { type: "user"; text: string }
  | { type: "queue"; items: string[] }
  | { type: "status"; running: boolean }
  | { type: "permission_request"; id: string; tool: string; input: Record<string, unknown> }
  | { type: "permission_resolved"; id: string; verdict: "allow" | "deny" }
  | { type: "model"; name: string; context_size?: number }
  | { type: "mode"; mode: PermissionMode }
  | ({ type: "turn_diff" } & TurnDiff)
