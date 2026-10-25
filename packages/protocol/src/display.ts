// What a renderer shows for a tool result beyond its text. The model only ever
// sees the text output; this rides alongside for the screen.

export type ToolDisplay =
  | { kind: "diff"; path: string; hunks: DiffHunk[]; added: number; removed: number }
  | { kind: "todo"; items: TodoItem[] }

// One hunk of a unified diff. Each line keeps its leading " ", "+" or "-" marker;
// the starts are 1-based line numbers in the old and new file.
export type DiffHunk = { old_start: number; new_start: number; lines: string[] }

export type TodoItem = { content: string; status: "pending" | "in_progress" | "done" }
