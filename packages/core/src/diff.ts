import { structuredPatch, type StructuredPatchHunk } from "diff"
import type { ToolDisplay } from "@adcode/protocol"

const CONTEXT_LINES = 3

/** A line diff of one file's change, shaped for display. */
export function diffDisplay(path: string, before: string, after: string): ToolDisplay {
  return hunksDisplay(path, structuredPatch(path, path, before, after, undefined, undefined, { context: CONTEXT_LINES }).hunks)
}

export function hunksDisplay(path: string, patch_hunks: StructuredPatchHunk[]): ToolDisplay {
  // Drop the "\ No newline at end of file" markers; they aren't lines of the file.
  const hunks = patch_hunks.map((hunk) => ({
    old_start: hunk.oldStart,
    new_start: hunk.newStart,
    lines: hunk.lines.filter((line) => !line.startsWith("\\")),
  }))
  const lines = hunks.flatMap((hunk) => hunk.lines)
  return {
    kind: "diff",
    path,
    hunks,
    added: lines.filter((line) => line.startsWith("+")).length,
    removed: lines.filter((line) => line.startsWith("-")).length,
  }
}
