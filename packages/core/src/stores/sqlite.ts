// A durable session store backed by SQLite. Sessions and their event logs
// survive restarts, and appends are atomic so a crash mid-turn leaves a
// replayable log rather than a torn write.

import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { SessionMeta, SessionStore } from "../store"

export type SqliteStore = SessionStore & { close(): void }

/** Open (creating if needed) a SQLite-backed store at `path`. */
export function createSqliteStore(path: string, now: () => number = Date.now): SqliteStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA foreign_keys = ON")
  migrate(db)

  return {
    async create_session(meta) {
      const id = crypto.randomUUID()
      db.query("INSERT INTO sessions (id, title, cwd, created_at, event_count) VALUES (?, ?, ?, ?, 0)").run(
        id,
        meta.title,
        meta.cwd,
        now(),
      )
      return id
    },

    async append_event(session_id, type, payload) {
      // One transaction so the event and the session's counter move together;
      // seq comes from the counter, giving a gap-free per-session ordering.
      const append = db.transaction(() => {
        const session = db
          .query<{ event_count: number }, [string]>("SELECT event_count FROM sessions WHERE id = ?")
          .get(session_id)
        if (!session) throw new Error(`unknown session: ${session_id}`)

        db.query("INSERT INTO events (session_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)").run(
          session_id,
          session.event_count,
          type,
          JSON.stringify(payload),
          now(),
        )
        db.query("UPDATE sessions SET event_count = event_count + 1 WHERE id = ?").run(session_id)
      })
      append()
    },

    async read_events(session_id) {
      return db
        .query<EventRow, [string]>(
          "SELECT session_id, seq, type, payload, created_at FROM events WHERE session_id = ? ORDER BY seq",
        )
        .all(session_id)
        .map((row) => ({
          session_id: row.session_id,
          seq: row.seq,
          type: row.type,
          payload: JSON.parse(row.payload),
          created_at: row.created_at,
        }))
    },

    async list_sessions() {
      return db
        .query<SessionMeta, []>("SELECT id, title, cwd, created_at FROM sessions ORDER BY created_at DESC")
        .all()
    },

    close() {
      db.close()
    },
  }
}

type EventRow = { session_id: string; seq: number; type: string; payload: string; created_at: number }

// Ordered schema steps. Each is applied once; new versions append to the list.
const MIGRATIONS = [
  `CREATE TABLE sessions (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     cwd TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     event_count INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE events (
     session_id TEXT NOT NULL REFERENCES sessions(id),
     seq INTEGER NOT NULL,
     type TEXT NOT NULL,
     payload TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (session_id, seq)
   );`,
]

function migrate(db: Database) {
  db.run("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)")
  const current = db.query<{ version: number }, []>("SELECT version FROM schema_version").get()
  if (!current) db.run("INSERT INTO schema_version (version) VALUES (0)")

  const applied = current?.version ?? 0
  for (let version = applied; version < MIGRATIONS.length; version += 1) {
    db.transaction(() => {
      db.run(MIGRATIONS[version]!)
      db.query("UPDATE schema_version SET version = ?").run(version + 1)
    })()
  }
}
