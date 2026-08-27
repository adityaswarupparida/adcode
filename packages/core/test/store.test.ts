// The store contract, run against both implementations so they behave
// identically, plus SQLite-specific durability and migration checks.

import { test, expect } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionStore } from "../src/store"
import { createMemoryStore } from "../src/stores/memory"
import { createSqliteStore } from "../src/stores/sqlite"

const factories: [name: string, make: () => SessionStore][] = [
  ["memory", () => createMemoryStore()],
  ["sqlite", () => createSqliteStore(":memory:")],
]

for (const [name, make] of factories) {
  test(`${name}: appends events in order and reads them back`, async () => {
    const store = make()
    const id = await store.create_session({ title: "t", cwd: "/tmp" })
    await store.append_event(id, "message", { role: "user", content: [] })
    await store.append_event(id, "turn_end", { reason: "completed" })

    const events = await store.read_events(id)
    expect(events.map((event) => event.seq)).toEqual([0, 1])
    expect(events.map((event) => event.type)).toEqual(["message", "turn_end"])
    expect(events[0]!.payload).toEqual({ role: "user", content: [] })
  })

  test(`${name}: appending to an unknown session throws`, async () => {
    const store = make()
    expect(store.append_event("nope", "message", {})).rejects.toThrow()
  })

  test(`${name}: lists sessions newest first`, async () => {
    let clock = 100
    const store =
      name === "memory" ? createMemoryStore(() => clock) : createSqliteStore(":memory:", () => clock)
    const first = await store.create_session({ title: "first", cwd: "/a" })
    clock = 200
    const second = await store.create_session({ title: "second", cwd: "/b" })

    const ids = (await store.list_sessions()).map((session) => session.id)
    expect(ids).toEqual([second, first])
  })
}

test("sqlite: events survive closing and reopening the database", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "adcode-db-")), "sessions.db")

  const first = createSqliteStore(path)
  const id = await first.create_session({ title: "persisted", cwd: "/tmp" })
  await first.append_event(id, "message", { role: "user", content: [{ type: "text", text: "hi" }] })
  first.close()

  const reopened = createSqliteStore(path)
  const events = await reopened.read_events(id)
  reopened.close()

  expect(events).toHaveLength(1)
  expect(events[0]!.payload).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] })
})

test("sqlite: reopening runs migrations once and leaves data intact", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "adcode-db-")), "sessions.db")

  const first = createSqliteStore(path)
  const id = await first.create_session({ title: "t", cwd: "/tmp" })
  first.close()

  // A second open must not re-run migrations or lose the session.
  const reopened = createSqliteStore(path)
  const sessions = await reopened.list_sessions()
  reopened.close()

  expect(sessions.map((session) => session.id)).toEqual([id])
})
