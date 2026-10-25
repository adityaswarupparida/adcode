// Checkpoints in a scratch git repository: a snapshot pair reports what changed,
// restore puts files back and removes ones created since, and the user's index and
// branch are left alone.

import { test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openCheckpoints } from "../src/checkpoint"
import { createSessionController } from "../src/controller"
import { createFileState } from "../src/file-state"
import { DEFAULT_MODELS_CONFIG } from "../src/models"
import { createFakeProvider } from "../src/providers/fake"
import { createMemoryStore } from "../src/stores/memory"
import { read, write } from "../src/tools/files"

let repo = ""

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), "adcode-checkpoint-"))
  await git("init", "--quiet")
  await Bun.write(join(repo, "a.txt"), "one\ntwo\n")
  await git("add", "a.txt")
  await git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "init")
})

afterEach(() => rmSync(repo, { recursive: true, force: true }))

async function git(...args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  const output = await new Response(proc.stdout).text()
  await proc.exited
  return output
}

test("outside a git repository there are no checkpoints", async () => {
  const plain = mkdtempSync(join(tmpdir(), "adcode-plain-"))
  expect(await openCheckpoints(plain)).toBeUndefined()
  rmSync(plain, { recursive: true, force: true })
})

test("a snapshot pair reports changed and created files with line counts", async () => {
  const checkpoints = (await openCheckpoints(repo))!
  const before = (await checkpoints.snapshot())!
  await Bun.write(join(repo, "a.txt"), "one\n2\n")
  await Bun.write(join(repo, "b.txt"), "new\n")
  const after = (await checkpoints.snapshot())!

  expect(await checkpoints.changes(before, after)).toEqual([
    { path: "a.txt", added: 1, removed: 1 },
    { path: "b.txt", added: 1, removed: 0 },
  ])
  const diffs = await checkpoints.diff(before, after)
  expect(diffs.map((diff) => (diff.kind === "diff" ? diff.path : ""))).toEqual(["a.txt", "b.txt"])
})

test("restore puts files back, removes created ones, and leaves the index alone", async () => {
  const checkpoints = (await openCheckpoints(repo))!
  const before = (await checkpoints.snapshot())!
  await Bun.write(join(repo, "a.txt"), "changed\n")
  await Bun.write(join(repo, "b.txt"), "new\n")

  expect(await checkpoints.restore(before)).toBe(true)
  expect(await Bun.file(join(repo, "a.txt")).text()).toBe("one\ntwo\n")
  expect(existsSync(join(repo, "b.txt"))).toBe(false)
  expect(await git("status", "--porcelain")).toBe("")
})

test("a turn that edits a file records a turn diff that can be reverted", async () => {
  const checkpoints = await openCheckpoints(repo)
  const controller = createSessionController({
    deps: { store: createMemoryStore(), tools: [read, write], cwd: repo, files: createFileState() },
    models: DEFAULT_MODELS_CONFIG,
    model: "fake",
    provider: createFakeProvider([
      [{ type: "tool_call", id: "1", name: "read", input: { path: "a.txt" } }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "tool_call", id: "2", name: "write", input: { path: "a.txt", content: "rewritten\n" } }, { type: "done", stop_reason: "tool_use" }],
      [{ type: "text", text: "done" }, { type: "done", stop_reason: "end_turn" }],
    ]),
    mode: "full_access",
    checkpoints,
  })
  const diffs: { before: string; files: unknown[] }[] = []
  controller.subscribe((event) => {
    if (event.type === "turn_diff") diffs.push(event)
  })

  controller.send("rewrite a.txt")
  await controller.idle()
  expect(diffs).toHaveLength(1)
  expect(diffs[0]!.files).toEqual([{ path: "a.txt", added: 1, removed: 2 }])

  expect(await controller.revert(diffs[0]!.before)).toBe(true)
  expect(await Bun.file(join(repo, "a.txt")).text()).toBe("one\ntwo\n")
})
