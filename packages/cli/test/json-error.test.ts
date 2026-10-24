// The JSON error locator: valid JSON reports nothing, and each common hand-editing
// mistake is pinned to the line and column where it happened, with a plain reason.

import { test, expect } from "bun:test"
import { findJsonError } from "../src/json-error"

test("valid JSON has no error", () => {
  expect(findJsonError('{\n  "a": [1, -2.5e3, true, null],\n  "b": { "c": "x\\"y" }\n}')).toBeUndefined()
})

test("a comment is reported on its own line", () => {
  expect(findJsonError('{\n  "a": 1,\n  // note\n  "b": 2\n}')).toEqual({
    line: 3,
    column: 3,
    message: "comments aren't allowed in JSON",
    source_line: "  // note",
  })
})

test("a trailing comma points at the comma", () => {
  expect(findJsonError('{\n  "a": 1,\n}')).toMatchObject({ line: 2, column: 9, message: expect.stringContaining("trailing comma") })
  expect(findJsonError("[1, 2,]")).toMatchObject({ line: 1, column: 6 })
})

test("a missing comma points at the end of the entry that lacks it", () => {
  expect(findJsonError('{\n  "a": 1\n  "b": 2\n}')).toEqual({
    line: 2,
    column: 9,
    message: "missing ',' after this value",
    source_line: '  "a": 1',
  })
})

test("unquoted keys and single quotes are named as such", () => {
  expect(findJsonError("{ a: 1 }")?.message).toBe("keys must be in double quotes")
  expect(findJsonError("{ \"a\": 'x' }")?.message).toBe("keys and strings must use double quotes")
})

test("entries pasted without their enclosing object point at the missing brace", () => {
  expect(findJsonError('\n  "anthropic": { "type": "anthropic" },\n  "nvidia": {}')).toEqual({
    line: 2,
    column: 3,
    message: "a key outside any object — is the outer '{' missing?",
    source_line: '  "anthropic": { "type": "anthropic" },',
  })
})

test("an unclosed object or string points at where it opened", () => {
  expect(findJsonError('{\n  "a": {\n    "b": 1\n')).toMatchObject({ line: 2, column: 8, message: "the file ends before this '{' is closed" })
  expect(findJsonError('{ "a": "oops }')).toMatchObject({ line: 1, column: 8, message: expect.stringContaining("never closed") })
})
