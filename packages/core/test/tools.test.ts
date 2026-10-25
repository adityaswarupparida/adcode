// File and search tools: path confinement, read-before-write, staleness, and
// the glob/grep behaviors, exercised against real files in a temp directory.

import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { confine } from "../src/paths"
import { buildRepoMap } from "../src/repo-map"
import { createFileState } from "../src/file-state"
import { edit, read, write } from "../src/tools/files"
import { glob, grep } from "../src/tools/search"
import { createTodoTool } from "../src/tools/todo"

// A canonical temp root, so confine's realpath matches join() in assertions.
function tempRoot() {
  return realpathSync(mkdtempSync(join(tmpdir(), "adcode-")))
}

function ctx(cwd: string) {
  return { signal: new AbortController().signal, cwd, files: createFileState() }
}

test("confine allows paths inside the root and rejects escapes", () => {
  const root = tempRoot()
  expect(confine(root, "a.txt")).toBe(join(root, "a.txt"))
  expect(confine(root, "sub/a.txt")).toBe(join(root, "sub/a.txt"))
  expect(confine(root, "../outside")).toBeUndefined()
  expect(confine(root, "/etc/passwd")).toBeUndefined()
})

test("read unlocks edit, and edit replaces the string", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "f.txt"), "hello world")
  const c = ctx(root)

  expect((await read.run({ path: "f.txt" }, c)).is_error).toBe(false)
  const result = await edit.run({ path: "f.txt", old_string: "world", new_string: "there" }, c)

  expect(result.is_error).toBe(false)
  expect(await Bun.file(join(root, "f.txt")).text()).toBe("hello there")
})

test("edit returns a diff display of the change for the screen", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "f.txt"), "a\nb\nc\n")
  const c = ctx(root)
  await read.run({ path: "f.txt" }, c)
  const result = await edit.run({ path: "f.txt", old_string: "b", new_string: "B" }, c)
  expect(result.display).toEqual({
    kind: "diff",
    path: "f.txt",
    hunks: [{ old_start: 1, new_start: 1, lines: [" a", "-b", "+B", " c"] }],
    added: 1,
    removed: 1,
  })
})

test("read on a directory says so instead of reporting a missing file", async () => {
  const root = tempRoot()
  mkdirSync(join(root, "src"))
  const result = await read.run({ path: "src" }, ctx(root))
  expect(result).toEqual({ output: "src is a directory; use glob to list its files", is_error: true })
})

test("read numbers each line so the model can cite and target edits", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "f.txt"), "first\nsecond\nthird")
  const c = ctx(root)

  const whole = await read.run({ path: "f.txt" }, c)
  expect(whole.output).toBe("1→first\n2→second\n3→third")

  // A ranged read numbers from the real file line, not from one.
  const ranged = await read.run({ path: "f.txt", offset: 1, limit: 1 }, c)
  expect(ranged.output).toBe("2→second")
})

test("edit without a prior read is rejected", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "f.txt"), "hello")
  const result = await edit.run({ path: "f.txt", old_string: "hello", new_string: "hi" }, ctx(root))
  expect(result.is_error).toBe(true)
  expect(result.output).toContain("read")
})

test("edit is rejected when the file changed since it was read", async () => {
  const root = tempRoot()
  const path = join(root, "f.txt")
  writeFileSync(path, "hello")
  const c = ctx(root)
  await read.run({ path: "f.txt" }, c)

  // Simulate an external change after the read.
  const future = new Date(Date.now() + 10_000)
  writeFileSync(path, "hello changed")
  utimesSync(path, future, future)

  const result = await edit.run({ path: "f.txt", old_string: "hello", new_string: "hi" }, c)
  expect(result.is_error).toBe(true)
  expect(result.output).toContain("changed")
})

test("edit fails when the string is not unique without replace_all", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "f.txt"), "a a a")
  const c = ctx(root)
  await read.run({ path: "f.txt" }, c)

  expect((await edit.run({ path: "f.txt", old_string: "a", new_string: "b" }, c)).is_error).toBe(true)
  const all = await edit.run({ path: "f.txt", old_string: "a", new_string: "b", replace_all: true }, c)
  expect(all.is_error).toBe(false)
  expect(await Bun.file(join(root, "f.txt")).text()).toBe("b b b")
})

test("file tools reject paths outside the root", async () => {
  const result = await read.run({ path: "../../../etc/passwd" }, ctx(tempRoot()))
  expect(result.is_error).toBe(true)
  expect(result.output).toContain("outside")
})

test("write creates a new file, and overwriting without a read is rejected", async () => {
  const root = tempRoot()
  const created = await write.run({ path: "new.txt", content: "hi" }, ctx(root))
  expect(created.is_error).toBe(false)
  expect(await Bun.file(join(root, "new.txt")).text()).toBe("hi")

  // A fresh context has not read the now-existing file, so overwriting is blocked.
  const overwrite = await write.run({ path: "new.txt", content: "bye" }, ctx(root))
  expect(overwrite.is_error).toBe(true)
  expect(overwrite.output).toContain("read")
})

test("glob finds file names and grep finds file contents", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "a.ts"), "const x = 1\nconst y = 2")
  writeFileSync(join(root, "b.ts"), "const z = 3")

  const globbed = await glob.run({ pattern: "*.ts" }, ctx(root))
  expect(globbed.output.split("\n").sort()).toEqual(["a.ts", "b.ts"])

  const grepped = await grep.run({ pattern: "const y" }, ctx(root))
  expect(grepped.output).toContain("a.ts:2:")
})

test("the todo tool renders the list and replaces it on each call", async () => {
  const todo = createTodoTool()
  const c = ctx(tempRoot())

  const first = await todo.run(
    { items: [{ content: "find the bug", status: "in_progress" }, { content: "fix it", status: "pending" }] },
    c,
  )
  expect(first.output).toBe("[~] find the bug\n[ ] fix it")

  // A second call replaces the list rather than appending to it.
  const second = await todo.run({ items: [{ content: "fix it", status: "done" }] }, c)
  expect(second.output).toBe("[x] fix it")

  // A planning tool must never trigger a permission prompt.
  expect(todo.read_only).toBe(true)
})

test("buildRepoMap renders a nested tree and skips vendored directories", async () => {
  const root = tempRoot()
  mkdirSync(join(root, "src"))
  mkdirSync(join(root, "node_modules", "left-pad"), { recursive: true })
  writeFileSync(join(root, "package.json"), "{}")
  writeFileSync(join(root, "src", "index.ts"), "")
  writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "")

  const map = await buildRepoMap(root)

  expect(map).toContain("src/")
  expect(map).toContain("index.ts")
  expect(map).toContain("package.json")
  expect(map).not.toContain("node_modules")
})

test("buildRepoMap caps the file count and marks the map partial", async () => {
  const root = tempRoot()
  for (let index = 0; index < 5; index++) writeFileSync(join(root, `f${index}.txt`), "")
  const map = await buildRepoMap(root, 2)
  expect(map).toContain("first 2 files")
})

test("grep's glob filter matches files at any depth", async () => {
  const root = tempRoot()
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src", "deep.ts"), "const target = 1")
  writeFileSync(join(root, "note.md"), "const target = 2")

  const grepped = await grep.run({ pattern: "target", glob: "*.ts" }, ctx(root))
  expect(grepped.output).toContain("src/deep.ts:1:")
  expect(grepped.output).not.toContain("note.md")
})

test("grep ignore_case option matches case-insensitively", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "test.ts"), "CONST x = 1\nconst y = 2\nConst z = 3")

  const caseSensitive = await grep.run({ pattern: "CONST" }, ctx(root))
  expect(caseSensitive.output).toContain("CONST")
  expect(caseSensitive.output).not.toContain("const y")
  expect(caseSensitive.output).not.toContain("Const z")

  const caseInsensitive = await grep.run({ pattern: "const", ignore_case: true }, ctx(root))
  expect(caseInsensitive.output).toContain("CONST")
  expect(caseInsensitive.output).toContain("const y")
  expect(caseInsensitive.output).toContain("Const z")
})

test("grep count_only option returns per-file match counts", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "a.ts"), "const x = 1\nconst y = 2\nconst z = 3")
  writeFileSync(join(root, "b.ts"), "const w = 4\nother = 5")
  writeFileSync(join(root, "c.md"), "no matches here")

  const counted = await grep.run({ pattern: "const", count_only: true }, ctx(root))
  expect(counted.output).toContain("a.ts: 3")
  expect(counted.output).toContain("b.ts: 1")
  expect(counted.output).not.toContain("c.md")

  const countedTs = await grep.run({ pattern: "const", count_only: true, glob: "*.ts" }, ctx(root))
  expect(countedTs.output).toContain("a.ts: 3")
  expect(countedTs.output).toContain("b.ts: 1")
  expect(countedTs.output).not.toContain("c.md")
})

test("grep files_only option returns unique matching file paths without line content", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "a.ts"), "const x = 1\nconst y = 2\nconst z = 3")
  writeFileSync(join(root, "b.ts"), "const w = 4\nother = 5")
  writeFileSync(join(root, "c.md"), "no matches here")

  const filesOnly = await grep.run({ pattern: "const", files_only: true }, ctx(root))
  const lines = filesOnly.output.split("\n").sort()
  expect(lines).toEqual(["a.ts", "b.ts"])
  expect(filesOnly.output).not.toContain("const")
  expect(filesOnly.output).not.toContain(": 3")
})

test("read reports how many lines it returned, from where, out of how many", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "f.txt"), "a\nb\nc\n")
  expect((await read.run({ path: "f.txt" }, ctx(root))).display).toEqual({ kind: "read", from: 1, lines: 3, total: 3 })
  expect((await read.run({ path: "f.txt", offset: 1, limit: 1 }, ctx(root))).display).toEqual({ kind: "read", from: 2, lines: 1, total: 3 })
})

test("glob and grep report how many files or matches they found", async () => {
  const root = tempRoot()
  writeFileSync(join(root, "a.ts"), "const x = 1\nconst y = 2\n")
  writeFileSync(join(root, "b.ts"), "const z = 3\n")
  expect((await glob.run({ pattern: "*.ts" }, ctx(root))).display).toEqual({ kind: "found", count: 2, unit: "file", capped: false })
  expect((await grep.run({ pattern: "const" }, ctx(root))).display).toEqual({ kind: "found", count: 3, unit: "match", capped: false })
  expect((await grep.run({ pattern: "const", files_only: true }, ctx(root))).display).toEqual({ kind: "found", count: 2, unit: "file", capped: false })
})
