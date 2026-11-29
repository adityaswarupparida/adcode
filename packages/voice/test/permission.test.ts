// Permission asks by voice: the question says what the call will do in a few words,
// and a short spoken reply is understood as yes, always or no.

import { test, expect } from "bun:test"
import { spokenAnswer, spokenQuestion } from "../src/permission"

test("a bash ask names the command, without flags, paths or a leading cd", () => {
  expect(spokenQuestion("bash", { command: "bun test" })).toBe("Can I run bun test?")
  expect(spokenQuestion("bash", { command: "cd packages/core && bun test --watch src/loop.test.ts" })).toBe("Can I run bun test loop.test.ts?")
  expect(spokenQuestion("bash", { command: "git log --oneline | head -5" })).toBe("Can I run git log?")
  expect(spokenQuestion("bash", { command: "bun test && bun run typecheck" })).toBe("Can I run bun test and bun run typecheck?")
  expect(spokenQuestion("bash", { command: "a; b; c" })).toBe("Can I run a and 2 more commands?")
})

test("a file ask names the file, and any other tool is named itself", () => {
  expect(spokenQuestion("edit", { path: "packages/core/src/loop.ts" })).toBe("Can I edit loop.ts?")
  expect(spokenQuestion("write", { path: "notes.md" })).toBe("Can I write notes.md?")
  expect(spokenQuestion("fetch", { url: "https://example.com" })).toBe("Can I use the fetch tool?")
})

test("short spoken replies are answers, and always wins over a plain yes", () => {
  expect(spokenAnswer("Yes.")).toBe("allow")
  expect(spokenAnswer("Yeah, go ahead.")).toBe("allow")
  expect(spokenAnswer("Okay")).toBe("allow")
  expect(spokenAnswer("Yes, and don't ask again.")).toBe("always")
  expect(spokenAnswer("Always.")).toBe("always")
  expect(spokenAnswer("No.")).toBe("deny")
  expect(spokenAnswer("Wait, not yet.")).toBe("deny")
})

test("anything else, or a long reply, isn't an answer", () => {
  expect(spokenAnswer("What does that command do?")).toBeUndefined()
  expect(spokenAnswer("Yes but first tell me which files the tests will touch")).toBeUndefined()
  expect(spokenAnswer("")).toBeUndefined()
})
