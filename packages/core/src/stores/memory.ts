// An in-memory session store. State is lost when the process exits, so it suits
// tests and one-off runs; the SQLite store is the durable equivalent.

import type { SessionMeta, SessionStore, StoredEvent } from "../store"

export function createMemoryStore(now: () => number = Date.now): SessionStore {
  const sessions = new Map<string, SessionMeta>()
  const events = new Map<string, StoredEvent[]>()

  return {
    async create_session(meta) {
      const id = crypto.randomUUID()
      sessions.set(id, { id, created_at: now(), ...meta })
      events.set(id, [])
      return id
    },
    async append_event(session_id, type, payload) {
      const log = events.get(session_id)
      if (!log) throw new Error(`unknown session: ${session_id}`)
      log.push({ session_id, seq: log.length, type, payload, created_at: now() })
    },
    async read_events(session_id) {
      return events.get(session_id) ?? []
    },
    async list_sessions() {
      return [...sessions.values()].sort((a, b) => b.created_at - a.created_at)
    },
  }
}
