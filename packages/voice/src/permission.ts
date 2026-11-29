// Permission asks by voice: a short question about what the call will do, and a spoken
// reply understood as an answer to it.

import type { PermissionAnswer } from "@adcode/core"

// A reply longer than this is a message of its own, even if it starts with "yes".
const MAX_ANSWER_WORDS = 8

/** What a permission ask says aloud, e.g. "Can I run bun test?" or "Can I edit loop.ts?". */
export function spokenQuestion(tool: string, input: Record<string, unknown>): string {
  if (tool === "bash" && typeof input.command === "string") return `Can I run ${spokenCommands(input.command)}?`
  const file = typeof input.path === "string" ? fileName(input.path) : undefined
  if ((tool === "edit" || tool === "write") && file) return `Can I ${tool} ${file}?`
  return `Can I use the ${tool} tool?`
}

/**
 * A spoken reply as an answer to a permission ask, or undefined if it isn't one.
 * "Always" wins over a plain yes, so "yes, don't ask again" stops the asking.
 */
export function spokenAnswer(reply: string): PermissionAnswer | undefined {
  const words = reply
    .toLowerCase()
    .replace(/[^a-z' ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!words || words.split(" ").length > MAX_ANSWER_WORDS) return undefined
  if (/\b(always|don't ask( me)? again|do not ask( me)? again|stop asking|from now on)\b/.test(words)) return "always"
  if (/^(no|nope|nah|don't|do not|wait|stop|hold on|cancel|not yet|deny)\b/.test(words)) return "deny"
  if (/^(yes|yeah|yep|yup|sure|ok|okay|go ahead|go for it|do it|please do|fine|alright|all right|allow|sounds good|of course)\b/.test(words)) {
    return "allow"
  }
  return undefined
}

// "cd app && bun test --watch" is read as "bun test": flags, paths and a leading cd are
// noise aloud, and a pipeline is named by its first command.
function spokenCommands(command: string): string {
  const commands = command
    .split(/&&|\|\||;/)
    .map((part) => part.split("|")[0]?.trim() ?? "")
    .filter((part) => part && !/^cd\s/.test(part))
    .map(spokenCommand)
    .filter(Boolean)
  if (commands.length === 0) return "a command"
  if (commands.length === 1) return commands[0] ?? "a command"
  if (commands.length === 2) return `${commands[0]} and ${commands[1]}`
  return `${commands[0]} and ${commands.length - 1} more commands`
}

// Its first three words that aren't flags, settings or redirections, paths as file names.
function spokenCommand(command: string): string {
  return command
    .replace(/["']/g, "")
    .split(/\s+/)
    .filter((word) => word && !word.startsWith("-") && !word.includes("=") && !/^\d?[<>]/.test(word))
    .slice(0, 3)
    .map(fileName)
    .join(" ")
}

function fileName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path
}
