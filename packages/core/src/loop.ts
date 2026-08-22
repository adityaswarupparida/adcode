// The agent loop.

import type { EngineEvent, TurnResult, Message, ToolResultBlock, ToolUseBlock } from "@adcode/protocol"
import { isToolUse } from "@adcode/protocol"
import type { ModelProvider } from "./provider"
import type { PermissionEngine } from "./permission"
import { findTool, toSchema, type Tool } from "./tool"
import type { SessionStore } from "./store"

export type LoopDeps = {
  provider: ModelProvider
  store: SessionStore
  permission: PermissionEngine
  tools: Tool[]
  cwd: string
}

export type RunParams = {
  session_id: string
  messages: Message[]
  deps: LoopDeps
  signal: AbortSignal
  max_turns?: number
}

type State = {
  messages: Message[]
  turn: number
  transition: string
  attempted_compaction: boolean
}

const DEFAULT_MAX_TURNS = 20

/**
 * Drives one user turn to completion, emitting events for what happens and
 * returning why the turn ended.
 *
 * Guarantees: every tool call receives exactly one result — on completion,
 * denial, error, or interrupt alike; cancellation aborts in-flight tools and the
 * model stream; `max_turns` caps a runaway loop.
 */
export async function* run(params: RunParams): AsyncGenerator<EngineEvent, TurnResult> {
  const { deps, signal } = params
  const max_turns = params.max_turns ?? DEFAULT_MAX_TURNS
  const state: State = {
    messages: params.messages,
    turn: 0,
    transition: "start",
    attempted_compaction: false,
  }

  while (true) {
    yield { type: "turn_start", turn: state.turn }
    if (state.turn >= max_turns) return yield* end(deps, params.session_id, { reason: "max_turns" })

    const streamed = yield* streamAssistant(deps, state.messages, signal)

    // Recoverable overflow: compact once and retry the same turn before failing.
    if (streamed.error === "context_exceeded") {
      if (state.attempted_compaction) {
        yield { type: "error", kind: "context_exceeded", message: "context exceeded after compaction" }
        return yield* end(deps, params.session_id, { reason: "error", error: "context_exceeded" })
      }
      state.messages = compact(state.messages)
      state.attempted_compaction = true
      state.transition = "context_compacted"
      yield { type: "notice", text: "context exceeded — compacted and retrying" }
      continue
    }

    if (streamed.error) {
      yield { type: "error", kind: streamed.error, message: streamed.message ?? streamed.error }
      return yield* end(deps, params.session_id, { reason: "error", error: streamed.error })
    }

    const assistant: Message = { role: "assistant", content: streamed.content }
    yield* commit(deps, params.session_id, assistant)
    state.messages = [...state.messages, assistant]

    const tool_uses = assistant.content.filter(isToolUse)
    if (tool_uses.length === 0) return yield* end(deps, params.session_id, { reason: "completed" })

    // Execute tools. Every tool_use produces exactly one result regardless of
    // deny / throw / abort, so the pairing invariant holds on every path.
    const results: ToolResultBlock[] = []
    for (const tool_use of tool_uses) {
      const result = yield* resolveToolUse(deps, tool_use, signal)
      results.push(result)
      yield { type: "tool_result", tool_use_id: result.tool_use_id, output: result.output, is_error: result.is_error }
    }

    const tool_message: Message = { role: "user", content: results }
    yield* commit(deps, params.session_id, tool_message)
    state.messages = [...state.messages, tool_message]

    if (signal.aborted) return yield* end(deps, params.session_id, { reason: "aborted" })

    state.turn += 1
    state.transition = "next_turn"
  }
}

// Consume the provider stream into accumulated content, surfacing the first
// recoverable error rather than throwing it up the loop.
async function* streamAssistant(deps: LoopDeps, messages: Message[], signal: AbortSignal) {
  const request = { messages, tools: deps.tools.map(toSchema) }
  const text_parts: string[] = []
  const tool_uses: ToolUseBlock[] = []

  for await (const event of deps.provider.stream(request, signal)) {
    if (event.type === "text") {
      text_parts.push(event.text)
      yield { type: "text", text: event.text } as EngineEvent
      continue
    }
    if (event.type === "tool_call") {
      tool_uses.push({ type: "tool_use", id: event.id, name: event.name, input: event.input })
      yield { type: "tool_use", id: event.id, name: event.name, input: event.input } as EngineEvent
      continue
    }
    if (event.type === "error") {
      return { content: [], error: event.kind, message: event.message }
    }
    // done: nothing to accumulate — stop_reason is advisory, tool presence decides the loop.
  }

  const text_parts_joined = text_parts.join("")
  const content = [
    ...(text_parts_joined ? [{ type: "text" as const, text: text_parts_joined }] : []),
    ...tool_uses,
  ]
  return { content, error: undefined as string | undefined, message: undefined as string | undefined }
}

// Run one tool call through the permission gate and its own error boundary.
async function* resolveToolUse(deps: LoopDeps, tool_use: ToolUseBlock, signal: AbortSignal) {
  if (signal.aborted) return errorResult(tool_use, "interrupted before execution")

  const tool = findTool(deps.tools, tool_use.name)
  if (!tool) return errorResult(tool_use, `no such tool: ${tool_use.name}`)

  const decision = await deps.permission.check(tool, tool_use.input)
  if (decision.verdict === "deny") {
    yield { type: "permission", tool: tool.name, verdict: "deny", reason: decision.reason } as EngineEvent
    return errorResult(tool_use, `permission denied: ${decision.reason}`)
  }
  yield { type: "permission", tool: tool.name, verdict: "allow" } as EngineEvent

  const result = await runToolSafely(tool, tool_use.input, { signal, cwd: deps.cwd })
  return { type: "tool_result" as const, tool_use_id: tool_use.id, output: result.output, is_error: result.is_error }
}

// The one place a throw is expected: a tool's side effects. Convert it to an
// is_error result so it never escapes the loop.
async function runToolSafely(tool: Tool, input: Record<string, unknown>, ctx: { signal: AbortSignal; cwd: string }) {
  try {
    return await tool.run(input, ctx)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { output: ctx.signal.aborted ? "interrupted" : message, is_error: true }
  }
}

function errorResult(tool_use: ToolUseBlock, message: string): ToolResultBlock {
  return { type: "tool_result", tool_use_id: tool_use.id, output: message, is_error: true }
}

// Frees context by dropping the oldest non-system message. This loses that
// message's information rather than summarizing it, so it is a last resort
// before a request that would otherwise fail on length.
function compact(messages: Message[]): Message[] {
  const dropIndex = messages.findIndex((message) => message.role !== "system")
  if (dropIndex === -1) return messages
  return messages.filter((_, index) => index !== dropIndex)
}

async function* commit(deps: LoopDeps, session_id: string, message: Message) {
  await deps.store.append_event(session_id, "message", message)
  yield { type: "message", message } as EngineEvent
}

async function* end(deps: LoopDeps, session_id: string, result: TurnResult) {
  await deps.store.append_event(session_id, "turn_end", result)
  yield { type: "turn_end", reason: result.reason, error: result.error } as EngineEvent
  return result
}
