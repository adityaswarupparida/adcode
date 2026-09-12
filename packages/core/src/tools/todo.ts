// A planning tool: the agent writes and updates a checklist so multi-step work
// stays on track and visible. Each call replaces the whole list, and the tool
// echoes it back, so the current plan is always the latest tool result in context.

import { z } from "zod"
import { defineTool, type Tool } from "../tool"

const TodoItem = z.object({
  content: z.string().min(1),
  status: z.enum(["pending", "in_progress", "done"]),
})

const MARKER = { pending: "[ ]", in_progress: "[~]", done: "[x]" } as const

/**
 * Create a fresh todo tool bound to its own list. Give each session its own
 * instance so one conversation's plan never leaks into another; the list lives
 * for the life of the instance.
 */
export function createTodoTool(): Tool {
  let items: z.infer<typeof TodoItem>[] = []
  return defineTool({
    name: "todo",
    description:
      "Record or update your plan as a checklist for a multi-step task. Pass the full list of items each time, each with a status of pending, in_progress, or done. Keep exactly one item in_progress.",
    input: z.object({ items: z.array(TodoItem) }),
    read_only: true,
    concurrency_safe: false,
    async run(input) {
      items = input.items
      return { output: render(items), is_error: false }
    },
  })
}

function render(items: z.infer<typeof TodoItem>[]): string {
  if (items.length === 0) return "(no todos)"
  return items.map((item) => `${MARKER[item.status]} ${item.content}`).join("\n")
}
