import type { ContentBlock, EngineEvent, TurnResult, Message, ToolDisplay, ToolResultBlock, ToolUseBlock } from "@adcode/protocol"
import { isToolUse } from "@adcode/protocol"
import type { ModelProvider } from "./provider"
import type { PermissionEngine } from "./permission"
import { findTool, toSchema, type Tool, type ToolContext } from "./tool"
import type { FileState } from "./file-state"
import type { SessionStore } from "./store"
import { computeBudget, type Budget } from "./context/budget"
import { estimateTokens, estimateTextTokens } from "./context/tokens"
import { compact } from "./context/compact"
import { renderSummary, type Summary } from "./context/summary"
import { capToolOutput, stubStaleResults } from "./context/hygiene"
import { COMPACTION_EVENT, type CompactionPayload } from "./context/persistence"
import { SYSTEM_PROMPT } from "./system-prompt"
import { noopLogger, type Logger, type LogRecord } from "./logger"

export type LoopDeps = {
  provider: ModelProvider
  store: SessionStore
  permission: PermissionEngine
  tools: Tool[]
  cwd: string
  files: FileState
  // Standing instructions (AGENTS.md), prepended to every request and never
  // compacted. Part of the fixed overhead that comes off the usable window.
  instructions?: string
  // A shallow map of the repository, sent once as grounding so the agent starts
  // oriented. Fixed overhead, like instructions.
  repo_map?: string
  // Overrides the built-in agent system prompt; defaults to SYSTEM_PROMPT.
  system_prompt?: string
  // Where structured logs go; defaults to discarding them.
  logger?: Logger
}

const MAX_TOOL_CONCURRENCY = 10

// A small allowance for message-role framing and estimate slack, on top of the
// counted system prompt, instructions, and tool schemas.
const SYSTEM_ALLOWANCE = 512
// Leave the most recent turns un-stubbed — they're the active working set.
const STUB_KEEP_RECENT = 6
// Old tool output is stubbed only once the working context passes this fraction of
// the compaction trigger. Earlier saves nothing and sends the agent re-reading files.
const STUB_PRESSURE = 0.6
// The same tool calls with the same inputs, this many turns in a row, earn a nudge
// to try something else; at the second count the loop stops and asks for an answer.
const REPEAT_NUDGE = 3
const REPEAT_STOP = 5
// Cap how many times the loop nudges a stalled model to keep going, so a model
// that keeps stopping short can't loop forever.
const MAX_CONTINUES = 3

export type RunParams = {
  session_id: string
  messages: Message[]
  summary?: Summary | null
  deps: LoopDeps
  signal: AbortSignal
  // Unset means no limit; set one where nobody is watching to interrupt.
  max_turns?: number
}

type State = {
  messages: Message[]
  summary: Summary | null
  pinned: string
  budget: Budget | null
  turn: number
  transition: string
  attempted_compaction: boolean
  started: number
  // Whether the agent has changed a file this turn, and whether it has since run
  // a test or build — so a completed turn that changed code without verifying can
  // be flagged rather than trusted.
  changed_files: boolean
  ran_verification: boolean
  // Nudges spent so far, capped by MAX_CONTINUES.
  continues: number
  // The previous turn's tool calls and how many turns in a row made exactly those.
  last_calls: string
  repeats: number
}

/**
 * Drives one user turn to completion. Every tool call gets exactly one result — on
 * completion, denial, error, or interrupt; cancellation aborts in-flight tools and
 * the model stream. A loop repeating the same calls is stopped, and `max_turns`,
 * when set, caps the number of turns.
 */
export async function* run(params: RunParams): AsyncGenerator<EngineEvent, TurnResult> {
  const { deps, signal } = params
  const max_turns = params.max_turns ?? Infinity
  const state: State = {
    messages: params.messages,
    summary: params.summary ?? null,
    pinned: params.summary?.pinned ?? firstUserText(params.messages),
    budget: contextBudget(deps),
    turn: 0,
    transition: "start",
    attempted_compaction: false,
    started: Date.now(),
    changed_files: false,
    ran_verification: false,
    continues: 0,
    last_calls: "",
    repeats: 0,
  }

  // Session and turn on every record let a reader stitch the run back together.
  const logger = deps.logger ?? noopLogger
  const log = (record: LogRecord) => logger.log({ session_id: params.session_id, turn: state.turn, ...record })

  while (true) {
    yield { type: "turn_start", turn: state.turn }
    if (state.turn >= max_turns) {
      const notice = `reached the ${max_turns}-step limit — asking for an answer from what it has so far`
      return yield* wrapUp(deps, params.session_id, state, signal, log, "max_turns", notice)
    }

    // Keep the working set under the trigger before spending a request on it.
    yield* maybeCompact(deps, params.session_id, state, signal)

    let streamed: StreamResult
    try {
      streamed = yield* streamAssistant(deps, state.summary, state.messages, signal, log)
    } catch (error) {
      // Ctrl-C aborts the in-flight stream, which throws AbortError. Catch it so an
      // interrupt ends the turn cleanly instead of crashing the process.
      if (signal.aborted) return yield* end(deps, params.session_id, { reason: "aborted" }, state)
      const message = error instanceof Error ? error.message : String(error)
      yield { type: "error", kind: "unknown", message }
      return yield* end(deps, params.session_id, { reason: "error", error: "unknown" }, state)
    }

    // Recoverable overflow: force a compaction and retry once before failing.
    if (streamed.error === "context_exceeded") {
      if (state.attempted_compaction) {
        yield {
          type: "error",
          kind: "context_exceeded",
          message: "context is full even after compacting — /clear to start fresh, or --resume to continue with the summary",
        }
        return yield* end(deps, params.session_id, { reason: "error", error: "context_exceeded" }, state)
      }
      yield* forceCompact(deps, params.session_id, state, signal)
      state.attempted_compaction = true
      state.transition = "context_compacted"
      yield { type: "notice", text: "context exceeded — compacted and retrying" }
      continue
    }

    if (streamed.error) {
      yield { type: "error", kind: streamed.error, message: streamed.message ?? streamed.error }
      return yield* end(deps, params.session_id, { reason: "error", error: streamed.error }, state)
    }

    const assistant: Message = { role: "assistant", content: streamed.content }
    yield* commit(deps, params.session_id, assistant)
    state.messages = [...state.messages, assistant]

    const tool_uses = assistant.content.filter(isToolUse)
    if (tool_uses.length === 0) {
      // A blank or half-done turn isn't a real finish — nudge a stalled model to
      // keep going rather than ending here.
      const nudge = continuationNudge(state, assistant)
      if (nudge && state.continues < MAX_CONTINUES) {
        state.continues += 1
        yield { type: "notice", text: nudge.notice }
        const message: Message = { role: "user", content: [{ type: "text", text: nudge.prompt }] }
        yield* commit(deps, params.session_id, message)
        state.messages = [...state.messages, message]
        state.turn += 1
        state.transition = "continue"
        continue
      }
      return yield* end(deps, params.session_id, { reason: "completed" }, state)
    }

    // Execute tools. Consecutive concurrency-safe tools run in parallel; the
    // rest run one at a time. Every tool_use produces exactly one result
    // regardless of deny / throw / abort, so the pairing invariant always holds.
    const cap = state.budget?.max_tool_output
    const results: ToolResultBlock[] = []
    for (const batch of partition(tool_uses, deps.tools)) {
      const resolved =
        batch.length > 1
          ? await mapConcurrent(batch, MAX_TOOL_CONCURRENCY, (tool_use) => resolveToolUse(deps, tool_use, signal))
          : [await resolveToolUse(deps, batch[0]!, signal)]
      for (const [index, item] of resolved.entries()) {
        for (const event of item.events) yield event
        // Cap oversized output at ingestion so one big result can't blow the budget.
        const result = cap ? { ...item.result, output: capToolOutput(item.result.output, cap) } : item.result
        observeChange(state, batch[index]!, result, deps.tools)
        log({ kind: "tool", name: batch[index]!.name, input: batch[index]!.input, is_error: result.is_error, output_chars: result.output.length })
        results.push(result)
        yield { type: "tool_result", tool_use_id: result.tool_use_id, output: result.output, is_error: result.is_error, display: item.display }
      }
    }

    const tool_message: Message = { role: "user", content: results }
    yield* commit(deps, params.session_id, tool_message)
    state.messages = [...state.messages, tool_message]

    if (signal.aborted) return yield* end(deps, params.session_id, { reason: "aborted" }, state)

    const calls = tool_uses.map((tool_use) => `${tool_use.name} ${JSON.stringify(tool_use.input)}`).join("\n")
    state.repeats = calls === state.last_calls ? state.repeats + 1 : 1
    state.last_calls = calls
    if (state.repeats >= REPEAT_STOP) {
      const notice = `repeated the same tool call ${REPEAT_STOP} times — asking for an answer from what it has so far`
      return yield* wrapUp(deps, params.session_id, state, signal, log, "stuck", notice)
    }
    if (state.repeats === REPEAT_NUDGE) {
      yield { type: "notice", text: `repeated the same tool call ${REPEAT_NUDGE} times — asking the model to try something else` }
      const nudge: Message = { role: "user", content: [{ type: "text", text: REPEAT_PROMPT }] }
      yield* commit(deps, params.session_id, nudge)
      state.messages = [...state.messages, nudge]
    }

    state.turn += 1
    state.transition = "next_turn"
  }
}

const REPEAT_PROMPT =
  "You have made exactly the same tool call several times in a row, and repeating it will not give a different result. Try a different approach, or answer with what you have."

const WRAP_UP_PROMPT =
  "Stop working on this now and do not call any more tools. Answer from what you have gathered so far, and say what you did not get to check."

// When the loop has to stop early, ask once more for an answer from what was
// gathered, so the user gets a result rather than a silent stop. Only the reply's
// text is kept: a tool call made anyway can't run, and an unpaired tool_use would
// break replay.
async function* wrapUp(
  deps: LoopDeps,
  session_id: string,
  state: State,
  signal: AbortSignal,
  log: (record: LogRecord) => void,
  reason: "max_turns" | "stuck",
  notice: string,
) {
  yield { type: "notice", text: notice } as EngineEvent
  const nudge: Message = { role: "user", content: [{ type: "text", text: WRAP_UP_PROMPT }] }
  yield* commit(deps, session_id, nudge)
  state.messages = [...state.messages, nudge]

  let content: ContentBlock[] = []
  try {
    content = (yield* streamAssistant(deps, state.summary, state.messages, signal, log)).content
  } catch {
    // An interrupt or a failed request leaves no answer; the turn still ends cleanly.
  }
  const text = content.filter((block) => block.type === "text")
  if (text.length > 0) {
    const answer: Message = { role: "assistant", content: text }
    yield* commit(deps, session_id, answer)
    state.messages = [...state.messages, answer]
  }
  return yield* end(deps, session_id, { reason }, state)
}

// The usable window is the context minus fixed per-request overhead (tool schemas
// plus `fixed_text`: system prompt + instructions). Null when the provider reports
// no fixed window, which turns compaction off.
export function computeContextBudget(
  context_size: number | undefined,
  tools: Tool[],
  fixed_text = "",
): Budget | null {
  if (!context_size) return null
  const overhead =
    estimateTextTokens(JSON.stringify(tools.map(toSchema))) + estimateTextTokens(fixed_text) + SYSTEM_ALLOWANCE
  return computeBudget(Math.max(context_size - overhead, 1_024))
}

// The budget for a set of deps, counting the system prompt and instructions the
// loop actually sends. Shared by the loop and the CLI's manual /compact.
export function contextBudget(
  deps: Pick<LoopDeps, "provider" | "tools" | "instructions" | "repo_map" | "system_prompt">,
): Budget | null {
  const fixed_text = (deps.system_prompt ?? SYSTEM_PROMPT) + (deps.instructions ?? "") + (deps.repo_map ?? "")
  return computeContextBudget(deps.provider.context_size, deps.tools, fixed_text)
}

// Shed stale tool bodies, then compact if the working context has grown past the
// trigger. A no-op without a budget or when nothing is old enough to fold.
async function* maybeCompact(deps: LoopDeps, session_id: string, state: State, signal: AbortSignal) {
  if (!state.budget) return
  const pressured = contextTokens(state.summary, state.messages) > state.budget.trigger * STUB_PRESSURE
  if (pressured) state.messages = stubStaleResults(state.messages, STUB_KEEP_RECENT)
  if (contextTokens(state.summary, state.messages) < state.budget.trigger) return
  yield* runCompaction(deps, session_id, state, state.budget, signal)
}

// Compact regardless of the trigger — the last resort after a request overflowed.
async function* forceCompact(deps: LoopDeps, session_id: string, state: State, signal: AbortSignal) {
  const budget = state.budget ?? computeBudget(estimateTokens(state.messages))
  yield* runCompaction(deps, session_id, state, budget, signal)
}

async function* runCompaction(deps: LoopDeps, session_id: string, state: State, budget: Budget, signal: AbortSignal) {
  const before = contextTokens(state.summary, state.messages)
  const started = Date.now()
  const result = await compact(deps.provider, state.summary, state.messages, budget, state.pinned, signal)
  if (!result) return
  state.summary = result.summary
  state.messages = result.messages
  const payload: CompactionPayload = { summary: result.summary, kept: result.messages }
  await deps.store.append_event(session_id, COMPACTION_EVENT, payload)
  const after = contextTokens(result.summary, result.messages)
  yield { type: "notice", text: `compacted context: ${before} → ${after} tokens in ${seconds(started)}` } as EngineEvent
}

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`
}

function contextTokens(summary: Summary | null, messages: Message[]): number {
  return estimateTokens(summary ? [renderSummary(summary), ...messages] : messages)
}

function textLength(message: Message): number {
  return message.content.reduce((total, block) => (block.type === "text" ? total + block.text.length : total), 0)
}

export function firstUserText(messages: Message[]): string {
  for (const message of messages) {
    if (message.role !== "user") continue
    const text = message.content.find((block) => block.type === "text")
    if (text && text.type === "text") return text.text
  }
  return ""
}

type StreamResult = { content: Message["content"]; error: string | undefined; message: string | undefined }

// Returns the first recoverable error as a result rather than throwing it up the
// loop. The summary, when one exists, leads the request in place of older turns.
async function* streamAssistant(
  deps: LoopDeps,
  summary: Summary | null,
  messages: Message[],
  signal: AbortSignal,
  log: (record: LogRecord) => void,
): AsyncGenerator<EngineEvent, StreamResult> {
  const system = `${deps.system_prompt ?? SYSTEM_PROMPT}\n\nWorking directory: ${deps.cwd}`
  const prefix: Message[] = [{ role: "system", content: [{ type: "text", text: system }] }]
  if (deps.repo_map) prefix.push({ role: "system", content: [{ type: "text", text: deps.repo_map }] })
  if (deps.instructions) prefix.push({ role: "system", content: [{ type: "text", text: deps.instructions }] })
  if (summary) prefix.push(renderSummary(summary))
  const request = { messages: [...prefix, ...messages], tools: deps.tools.map(toSchema) }
  // Log the conversation, not the static prefix (system prompt, repo map, AGENTS.md)
  // that repeats identically every request — note its size instead of re-dumping it.
  const prefix_chars = prefix.reduce((total, message) => total + textLength(message), 0)
  log({ kind: "request", messages, tools: request.tools.map((tool) => tool.name), prefix_chars })
  const started = Date.now()
  // Blocks are kept in the order they streamed: a backend that binds its
  // reasoning to what preceded it rejects a reply replayed in a different order.
  const content: ContentBlock[] = []

  for await (const event of deps.provider.stream(request, signal)) {
    // Streamed reasoning is display only; a finished block arrives separately
    // when the backend needs it sent back.
    if (event.type === "thinking") {
      yield { type: "thinking", text: event.text } as EngineEvent
      continue
    }
    if (event.type === "thinking_block") {
      content.push(event.block)
      continue
    }
    if (event.type === "text") {
      if (!event.text) continue
      const last = content.at(-1)
      if (last?.type === "text") last.text += event.text
      else content.push({ type: "text", text: event.text })
      yield { type: "text", text: event.text } as EngineEvent
      continue
    }
    if (event.type === "tool_call") {
      content.push({ type: "tool_use", id: event.id, name: event.name, input: event.input })
      yield { type: "tool_use", id: event.id, name: event.name, input: event.input } as EngineEvent
      continue
    }
    if (event.type === "usage") {
      log({ kind: "usage", ...event.usage })
      yield { type: "usage", usage: event.usage } as EngineEvent
      continue
    }
    if (event.type === "error") {
      log({ kind: "response", duration_ms: Date.now() - started, error: event.kind, message: event.message })
      return { content: [], error: event.kind, message: event.message }
    }
    // done: nothing to accumulate — stop_reason is advisory, tool presence decides the loop.
  }

  log({
    kind: "response",
    duration_ms: Date.now() - started,
    text: content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    tool_calls: content.filter(isToolUse).map((tool_use) => tool_use.name),
  })
  return { content, error: undefined as string | undefined, message: undefined as string | undefined }
}

// A test/build/typecheck/lint invocation — the commands that actually verify a
// change, as opposed to inspecting or running the program.
const VERIFICATION = /\b(test|tests|build|tsc|typecheck|type-check|lint|vitest|jest|pytest|rspec|cargo (test|build|check)|go (test|build|vet)|make)\b/

// Update the change/verify flags from one tool result: a successful file-editing
// tool counts as a change, a test/build command as a verification.
function observeChange(state: State, tool_use: ToolUseBlock, result: ToolResultBlock, tools: Tool[]) {
  if (result.is_error) return
  if (findTool(tools, tool_use.name)?.edits_files) state.changed_files = true
  if (tool_use.name === "bash") {
    const command = tool_use.input.command
    if (typeof command === "string" && VERIFICATION.test(command)) state.ran_verification = true
  }
}

type Continuation = { prompt: string; notice: string }

// Decide whether a turn with no tool call is genuinely finished or a stall worth
// nudging. A change left unverified, or an empty response, is a stall; anything
// else (the model said its piece and did no work) is treated as a real finish.
function continuationNudge(state: State, assistant: Message): Continuation | null {
  if (state.changed_files && !state.ran_verification) {
    return {
      prompt:
        "You changed files but have not run the project's tests or build. Run them now, read the output, and fix any failures before finishing.",
      notice: "changed files without verifying — asking the model to run the tests",
    }
  }
  const has_text = assistant.content.some((block) => block.type === "text" && block.text.trim().length > 0)
  if (!has_text) {
    return {
      prompt: "Continue — take the next concrete action using a tool. Do not stop until the task is complete and verified.",
      notice: "model stopped without finishing — asking it to continue",
    }
  }
  return null
}

type ResolvedTool = { events: EngineEvent[]; result: ToolResultBlock; display?: ToolDisplay }

// Run one tool call through the permission gate and its own error boundary,
// collecting its events so a parallel batch can emit them in order.
async function resolveToolUse(deps: LoopDeps, tool_use: ToolUseBlock, signal: AbortSignal): Promise<ResolvedTool> {
  if (signal.aborted) return { events: [], result: errorResult(tool_use, "interrupted before execution") }

  const tool = findTool(deps.tools, tool_use.name)
  if (!tool) return { events: [], result: errorResult(tool_use, `no such tool: ${tool_use.name}`) }

  const decision = await deps.permission.check(tool, tool_use.input)
  if (decision.verdict === "deny") {
    return {
      events: [{ type: "permission", tool: tool.name, verdict: "deny", reason: decision.reason }],
      result: errorResult(tool_use, `permission denied: ${decision.reason}`),
    }
  }

  const result = await runToolSafely(tool, tool_use.input, { signal, cwd: deps.cwd, files: deps.files })
  return {
    events: [{ type: "permission", tool: tool.name, verdict: "allow" }],
    result: { type: "tool_result", tool_use_id: tool_use.id, output: result.output, is_error: result.is_error },
    display: result.display,
  }
}

// Group tool calls into runs of consecutive concurrency-safe tools; anything
// else (unsafe, or an unknown tool) is a run of one. Fail-closed: a tool that
// can't be found is treated as unsafe.
function partition(tool_uses: ToolUseBlock[], tools: Tool[]): ToolUseBlock[][] {
  const safe = (tool_use: ToolUseBlock) => findTool(tools, tool_use.name)?.concurrency_safe ?? false
  const batches: ToolUseBlock[][] = []
  for (const tool_use of tool_uses) {
    const last = batches.at(-1)
    if (safe(tool_use) && last && safe(last[0]!)) last.push(tool_use)
    else batches.push([tool_use])
  }
  return batches
}

// Run up to `limit` tasks at once, preserving input order in the results.
async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

// The one place a throw is expected: a tool's side effects. Convert it to an
// is_error result so it never escapes the loop.
async function runToolSafely(tool: Tool, input: Record<string, unknown>, ctx: ToolContext) {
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

async function* commit(deps: LoopDeps, session_id: string, message: Message) {
  await deps.store.append_event(session_id, "message", message)
  yield { type: "message", message } as EngineEvent
}

async function* end(deps: LoopDeps, session_id: string, result: TurnResult, state: State) {
  // A completed turn that changed code but never ran a check can't be trusted to
  // have verified itself, whatever the agent said. Surface that, don't assert it.
  if (result.reason === "completed" && state.changed_files && !state.ran_verification) {
    yield { type: "notice", text: "files changed but no test or build was run this turn" } as EngineEvent
  }
  const duration_ms = Date.now() - state.started
  const tokens = contextTokens(state.summary, state.messages)
  ;(deps.logger ?? noopLogger).log({ kind: "turn_end", session_id, turn: state.turn, reason: result.reason, error: result.error, duration_ms, tokens })
  await deps.store.append_event(session_id, "turn_end", result)
  yield { type: "turn_end", reason: result.reason, error: result.error, duration_ms, tokens } as EngineEvent
  return result
}
