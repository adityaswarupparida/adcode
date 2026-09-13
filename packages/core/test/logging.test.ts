// Structured logging: the loop emits request/response/tool/turn_end records tagged
// with the session and turn, and the file sink writes them as JSONL.

import { test, expect } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import type { Message } from "@adcode/protocol"
import { run } from "../src/loop"
import { createFileLogger } from "../src/loggers/file"
import type { Logger, LogRecord } from "../src/logger"
import { defineTool } from "../src/tool"
import { createPermissionEngine } from "../src/permission"
import { createMemoryStore } from "../src/stores/memory"
import { createFileState } from "../src/file-state"
import { createFakeProvider } from "../src/providers/fake"

const text = (role: Message["role"], body: string): Message => ({ role, content: [{ type: "text", text: body }] })

function capturing(): Logger & { records: LogRecord[] } {
  const records: LogRecord[] = []
  return { records, log: (record) => void records.push(record) }
}

const okTool = (name: string) =>
  defineTool({
    name,
    description: name,
    input: z.object({}),
    read_only: true,
    concurrency_safe: false,
    async run() {
      return { output: "ok", is_error: false }
    },
  })

test("the loop logs request, response, tool, and turn_end, all tagged with the session", async () => {
  const store = createMemoryStore()
  const session_id = await store.create_session({ title: "t", cwd: process.cwd() })
  const logger = capturing()
  const provider = createFakeProvider([
    [{ type: "tool_call", id: "1", name: "edit", input: {} }, { type: "done", stop_reason: "tool_use" }],
    [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
  ])
  const allowAll = createPermissionEngine(() => "allow", async () => "allow")
  const deps = {
    provider,
    store,
    permission: allowAll,
    tools: [okTool("edit")],
    cwd: process.cwd(),
    files: createFileState(),
    logger,
  }

  const generator = run({ session_id, messages: [text("user", "go")], deps, signal: new AbortController().signal })
  for (let step = await generator.next(); !step.done; step = await generator.next());

  const kinds = logger.records.map((record) => record.kind)
  expect(kinds).toContain("request")
  expect(kinds).toContain("response")
  expect(kinds).toContain("tool")
  expect(kinds).toContain("turn_end")
  expect(logger.records.every((record) => record.session_id === session_id)).toBe(true)
  expect(logger.records.find((record) => record.kind === "tool")?.name).toBe("edit")

  // The static prefix is summarized by size, not re-dumped into every request.
  const request = logger.records.find((record) => record.kind === "request")
  expect(request?.prefix_chars as number).toBeGreaterThan(0)
  expect((request?.messages as Message[]).map((message) => message.role)).not.toContain("system")
})

test("createFileLogger writes one timestamped JSON object per line", () => {
  const path = join(mkdtempSync(join(tmpdir(), "adcode-log-")), "run.jsonl")
  const logger = createFileLogger(path)
  logger.log({ kind: "request", session_id: "s", turn: 0 })
  logger.log({ kind: "turn_end", session_id: "s", turn: 0, reason: "completed" })

  const lines = readFileSync(path, "utf8").trim().split("\n")
  expect(lines.length).toBe(2)
  const first = JSON.parse(lines[0]!)
  expect(first.kind).toBe("request")
  expect(first.ts).toBeDefined()
})
