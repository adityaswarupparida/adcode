// Session persistence behind an interface. The loop appends events and reads
// them back; it never knows the concrete store. The event log is the source of
// truth — session state is a projection built by replaying it, and `message`
// events carry the full Message so replay reconstructs the conversation.

import type { Message } from "@adcode/protocol"

export type SessionMeta = {
  id: string
  title: string
  cwd: string
  created_at: number
}

// Persisted events use snake_case fields so a SQL schema maps directly.
export type StoredEvent = {
  session_id: string
  seq: number
  type: string
  payload: unknown
  created_at: number
}

/**
 * Append-only session storage. An implementation is correct when replaying a
 * session's events rebuilds a valid conversation, including after a crash.
 */
export type SessionStore = {
  create_session(meta: Omit<SessionMeta, "id" | "created_at">): Promise<string>
  append_event(session_id: string, type: string, payload: unknown): Promise<void>
  read_events(session_id: string): Promise<StoredEvent[]>
  list_sessions(): Promise<SessionMeta[]>
}

// Rebuild the conversation by replaying `message` events in order.
export function replayMessages(events: StoredEvent[]): Message[] {
  return events.filter((event) => event.type === "message").map((event) => event.payload as Message)
}
