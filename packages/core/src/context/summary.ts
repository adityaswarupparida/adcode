// The compaction summary. `pinned` is the original task, re-spliced by code so the
// model can't touch it; `body` is regenerated each compaction, and the cap is
// enforced here rather than by trusting the model to stop.

import type { Message } from "@adcode/protocol"
import type { ModelProvider } from "../provider"
import { estimateTextTokens } from "./tokens"

export type Summary = {
  pinned: string
  body: string
}

const SUMMARY_TAG = "[conversation summary — the turns before this were compacted]"

// Render the summary as a single system message: the pinned task, then sections.
export function renderSummary(summary: Summary): Message {
  const pinned = summary.pinned ? `TASK: ${summary.pinned}\n\n` : ""
  return { role: "system", content: [{ type: "text", text: `${SUMMARY_TAG}\n${pinned}${summary.body}` }] }
}

// Rewrite the body from the old turns and the previous body. Over the cap, ask
// once for half the length, then truncate.
export async function regenerateBody(
  provider: ModelProvider,
  previous: string,
  old_turns: Message[],
  summary_cap: number,
  signal: AbortSignal,
): Promise<string> {
  const prompt = buildPrompt(previous, old_turns)
  let body = await summarizeOnce(provider, prompt, signal)
  if (estimateTextTokens(body) > summary_cap) {
    body = await summarizeOnce(provider, `${prompt}\n\n${TOO_LONG}`, signal)
  }
  return capTokens(body.trim(), summary_cap)
}

const TOO_LONG =
  "That was too long. Rewrite it in half the length — drop resolved errors and files no longer in play first."

const SECTIONS = [
  "DECISIONS: key choices and why",
  "STATE: current subtask, what is done and in flight",
  "FILES: path -> its role or the change made",
  "ERRORS: failures seen and how they were resolved",
  "OPEN: unresolved questions or TODOs",
]

function buildPrompt(previous: string, old_turns: Message[]): string {
  const prior = previous ? `Existing summary to fold in and update:\n${previous}\n\n` : ""
  return [
    "You maintain a running summary of a coding session so work can continue after older messages are dropped.",
    "Rewrite the summary under exactly these sections, one short line per fact:",
    SECTIONS.map((section) => `- ${section}`).join("\n"),
    "Preserve concrete detail (file paths, decisions, error fixes, the next step). Omit a section if empty. Do not add other sections or any preamble.",
    "",
    `${prior}Conversation to summarize:\n${renderTurns(old_turns)}`,
  ].join("\n")
}

function renderTurns(turns: Message[]): string {
  return turns
    .map((message) =>
      message.content
        .flatMap((block) => {
          if (block.type === "text") return [`${message.role}: ${block.text}`]
          if (block.type === "tool_use") return [`${message.role} calls ${block.name}(${JSON.stringify(block.input)})`]
          if (block.type === "tool_result") return [`tool result: ${block.output}`]
          // Reasoning isn't part of what was said or done, so the summary leaves it out.
          return []
        })
        .join("\n"),
    )
    .join("\n")
}

async function summarizeOnce(provider: ModelProvider, prompt: string, signal: AbortSignal): Promise<string> {
  const request = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: prompt }] }], tools: [] }
  const parts: string[] = []
  for await (const event of provider.stream(request, signal)) {
    if (event.type === "text") parts.push(event.text)
  }
  return parts.join("")
}

function capTokens(text: string, summary_cap: number): string {
  const limit = summary_cap * 4
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…(summary truncated at cap)`
}

export function isSummaryMessage(message: Message): boolean {
  return (
    message.role === "system" &&
    message.content.some((block) => block.type === "text" && block.text.startsWith(SUMMARY_TAG))
  )
}
