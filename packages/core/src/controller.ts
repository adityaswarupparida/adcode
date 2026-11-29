// One conversation for any client: the TUI, the line REPL, a headless run, or a
// process on the other end of a pipe. Clients send commands and render events.

import type { Message, PermissionMode, SessionEvent, ToolDisplay, TurnDiff, Usage } from "@adcode/protocol"
import type { Checkpoints } from "./checkpoint"
import { compact } from "./context/compact"
import { COMPACTION_EVENT, replayContext } from "./context/persistence"
import { renderSummary, type Summary } from "./context/summary"
import { estimateTokens } from "./context/tokens"
import { contextBudget, firstUserText, run, type LoopDeps } from "./loop"
import { providerFor, type ModelsConfig } from "./models"
import { createPermissionEngine, modePolicy, type PermissionAsker } from "./permission"
import type { ModelProvider } from "./provider"
import { replayMessages, type SessionMeta, type StoredEvent } from "./store"

export type SessionControllerParams = {
  // Everything the loop needs except the model and the permission engine, which
  // the controller owns so a client can switch or answer them.
  deps: Omit<LoopDeps, "provider" | "permission">
  models: ModelsConfig
  model: string
  // Already preflighted by the caller.
  provider: ModelProvider
  mode?: PermissionMode
  // Caps model round trips per message; unset means no limit.
  max_turns?: number
  // Without them (outside a git repo) no turn diffs are recorded.
  checkpoints?: Checkpoints
}

// "always" allows this call and every later matching one for the rest of the session.
export type PermissionAnswer = "allow" | "always" | "deny"

export type ControllerState = {
  cwd: string
  session_id: string | undefined
  title: string
  model: string
  context_size: number | undefined
  // How much of the window the last request filled, as the backend reported it;
  // an estimate of the conversation alone until a request has reported usage.
  context_tokens: number
  mode: PermissionMode
  running: boolean
  queue: string[]
}

/**
 * Drives one conversation through commands and reports it through events. A message
 * sent mid-turn queues and runs after. A permission ask is an event answered by
 * `resolvePermission`, so a client in another process can answer it too.
 */
export type SessionController = {
  subscribe(listener: (event: SessionEvent) => void): () => void
  state(): ControllerState
  send(text: string): void
  // Adds standing instructions for the model to every turn that starts from now on, until
  // the returned function removes them; a client uses it to say how it shows replies.
  instruct(text: string): () => void
  // Stops the running turn, denies any open permission ask, and drops the queue.
  interrupt(): void
  resolvePermission(id: string, answer: PermissionAnswer): void
  setMode(mode: PermissionMode): void
  setModel(name: string): Promise<boolean>
  compact(): Promise<void>
  clear(): void
  resume(session_id: string): Promise<boolean>
  listSessions(): Promise<SessionMeta[]>
  diff(before: string, after: string): Promise<ToolDisplay[]>
  revert(before: string): Promise<boolean>
  // Resolves once no turn is running and the queue is empty.
  idle(): Promise<void>
}

type PendingAsk = { tool: string; input: Record<string, unknown>; resolve(verdict: "allow" | "deny"): void }

type Conversation = { id: string | undefined; title: string; messages: Message[]; summary: Summary | null }

const EMPTY_USAGE: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }

export function createSessionController(params: SessionControllerParams): SessionController {
  const store = params.deps.store
  const listeners = new Set<(event: SessionEvent) => void>()
  const pending = new Map<string, PendingAsk>()
  const always = new Set<string>()
  const state = {
    provider: params.provider,
    model: params.model,
    mode: params.mode ?? ("ask" as PermissionMode),
    conversation: { id: undefined, title: "", messages: [], summary: null } as Conversation,
    running: false,
    abort: undefined as AbortController | undefined,
    queue: [] as string[],
    idle_waiters: [] as (() => void)[],
    // The prompt size the backend last reported; undefined until a request reports usage.
    prompt_tokens: undefined as number | undefined,
    outbox: [] as SessionEvent[],
    delivering: false,
    client_instructions: [] as string[],
  }

  // A listener may send a command that emits (answering an ask, say). Those events
  // wait until the current one has reached every listener, so all see one order.
  const emit = (event: SessionEvent) => {
    state.outbox.push(event)
    if (state.delivering) return
    state.delivering = true
    for (let next = state.outbox.shift(); next; next = state.outbox.shift()) {
      for (const listener of listeners) listener(next)
    }
    state.delivering = false
  }
  const notice = (text: string) => emit({ type: "notice", text })
  const instructions = () => [params.deps.instructions, ...state.client_instructions].filter(Boolean).join("\n\n") || undefined

  const ask: PermissionAsker = (tool, input) => {
    if (always.has(allowKey(tool.name, input))) return Promise.resolve("allow")
    const id = crypto.randomUUID()
    return new Promise((resolve) => {
      pending.set(id, { tool: tool.name, input, resolve })
      emit({ type: "permission_request", id, tool: tool.name, input })
    })
  }
  // The policy reads the mode on every call, so a mode switch applies mid-turn.
  const permission = createPermissionEngine((tool, input) => modePolicy(state.mode)(tool, input), ask)

  const settle = (id: string, verdict: "allow" | "deny") => {
    const request = pending.get(id)
    if (!request) return
    pending.delete(id)
    request.resolve(verdict)
    emit({ type: "permission_resolved", id, verdict })
  }

  const setRunning = (running: boolean) => {
    state.running = running
    emit({ type: "status", running })
    if (running) return
    for (const resolve of state.idle_waiters.splice(0)) resolve()
  }

  // Refuses a command that would rewrite the conversation under a running turn.
  const busy = () => {
    if (state.running) notice("wait for the current turn to finish, or interrupt it")
    return state.running
  }

  const runTurn = async (text: string) => {
    const session_id = state.conversation.id ?? (await createSession(text))
    const user_message: Message = { role: "user", content: [{ type: "text", text }] }
    await store.append_event(session_id, "message", user_message)
    emit({ type: "user", text })

    const before = await params.checkpoints?.snapshot()
    const abort = (state.abort = new AbortController())
    const deps: LoopDeps = { ...params.deps, instructions: instructions(), provider: state.provider, permission }
    try {
      const turn = run({
        session_id,
        messages: [...state.conversation.messages, user_message],
        summary: state.conversation.summary,
        deps,
        signal: abort.signal,
        max_turns: params.max_turns,
      })
      for await (const event of turn) {
        emit(event)
        await recordForDisplay(session_id, event)
      }
    } catch (error) {
      // The loop handles its own failures; a throw here is an abort mid-compaction
      // or a store error, and only the latter is worth reporting.
      if (!abort.signal.aborted) emit({ type: "error", kind: "unknown", message: errorMessage(error) })
    }
    state.abort = undefined
    await recordTurnDiff(session_id, before)

    // Carry forward exactly what the store recorded, including any compaction.
    const next = replayContext(await store.read_events(session_id))
    state.conversation.messages = next.messages
    state.conversation.summary = next.summary
  }

  const createSession = async (text: string) => {
    const title = text.slice(0, 60)
    const id = await store.create_session({ title, cwd: params.deps.cwd })
    state.conversation.id = id
    state.conversation.title = title
    emit({ type: "session_created", id, title })
    return id
  }

  // Usage and tool displays don't feed the model, but a resumed session shows them.
  const recordForDisplay = async (session_id: string, event: SessionEvent) => {
    if (event.type === "usage") {
      state.prompt_tokens = event.usage.input_tokens + event.usage.cache_read_tokens + event.usage.cache_write_tokens
      await store.append_event(session_id, "usage", event.usage)
    }
    if (event.type === "tool_result" && event.display) {
      await store.append_event(session_id, "tool_display", { tool_use_id: event.tool_use_id, display: event.display })
    }
  }

  const recordTurnDiff = async (session_id: string, before: string | undefined) => {
    if (!before || !params.checkpoints) return
    const after = await params.checkpoints.snapshot()
    if (!after || after === before) return
    const diff: TurnDiff = { before, after, files: await params.checkpoints.changes(before, after) }
    await store.append_event(session_id, "turn_diff", diff)
    emit({ type: "turn_diff", ...diff })
  }

  const drain = async (first: string) => {
    for (let next: string | undefined = first; next !== undefined; next = state.queue.shift()) {
      if (next !== first) emit({ type: "queue", items: [...state.queue] })
      // A store failure before the loop starts must still end the turn, not strand it running.
      await runTurn(next).catch((error) => emit({ type: "error", kind: "unknown", message: errorMessage(error) }))
    }
    setRunning(false)
  }

  const loadConversation = (conversation: Conversation, events: StoredEvent[]) => {
    state.conversation = conversation
    state.prompt_tokens = undefined
    always.clear()
    emit({ type: "session", id: conversation.id, title: conversation.title, ...historyFrom(events) })
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    state() {
      return {
        cwd: params.deps.cwd,
        session_id: state.conversation.id,
        title: state.conversation.title,
        model: state.model,
        context_size: state.provider.context_size,
        context_tokens: state.prompt_tokens ?? estimateTokens(workingContext(state.conversation)),
        mode: state.mode,
        running: state.running,
        queue: [...state.queue],
      }
    },

    send(text) {
      const trimmed = text.trim()
      if (!trimmed) return
      if (state.running) {
        state.queue.push(trimmed)
        emit({ type: "queue", items: [...state.queue] })
        return
      }
      // Marked running before the first await, so a second send can't start a second turn.
      setRunning(true)
      void drain(trimmed)
    },

    instruct(text) {
      state.client_instructions.push(text)
      return () => {
        const index = state.client_instructions.indexOf(text)
        if (index >= 0) state.client_instructions.splice(index, 1)
      }
    },

    interrupt() {
      if (state.queue.length > 0) {
        state.queue.length = 0
        emit({ type: "queue", items: [] })
      }
      state.abort?.abort()
      for (const id of [...pending.keys()]) settle(id, "deny")
    },

    resolvePermission(id, answer) {
      const request = pending.get(id)
      if (!request) return
      if (answer !== "always") return settle(id, answer)
      const key = allowKey(request.tool, request.input)
      always.add(key)
      // A parallel batch may hold other asks the new rule already covers.
      for (const [other_id, other] of [...pending]) {
        if (allowKey(other.tool, other.input) === key) settle(other_id, "allow")
      }
    },

    setMode(mode) {
      state.mode = mode
      emit({ type: "mode", mode })
    },

    async setModel(name) {
      if (busy()) return false
      const next = providerFor(params.models, name)
      const check = await next.preflight?.()
      if (check && !check.ok) {
        emit({ type: "error", kind: "model", message: check.message })
        return false
      }
      state.provider = next
      state.model = name
      emit({ type: "model", name, context_size: next.context_size })
      return true
    },

    async compact() {
      if (busy()) return
      const conversation = state.conversation
      if (!conversation.id) return notice("nothing to compact yet")
      const budget = contextBudget({ ...params.deps, instructions: instructions(), provider: state.provider })
      if (!budget) return notice("compaction is unavailable for this model")

      setRunning(true)
      const abort = (state.abort = new AbortController())
      const pinned = conversation.summary?.pinned ?? firstUserText(conversation.messages)
      const result = await compact(state.provider, conversation.summary, conversation.messages, budget, pinned, abort.signal).catch(
        () => undefined,
      )
      state.abort = undefined
      if (result) {
        await store.append_event(conversation.id, COMPACTION_EVENT, { summary: result.summary, kept: result.messages })
        conversation.messages = result.messages
        conversation.summary = result.summary
        state.prompt_tokens = undefined
      }
      notice(result ? "compacted the context" : "not enough history to compact")
      setRunning(false)
    },

    clear() {
      if (busy()) return
      loadConversation({ id: undefined, title: "", messages: [], summary: null }, [])
    },

    async resume(session_id) {
      if (busy()) return false
      const meta = (await store.list_sessions()).find((session) => session.id === session_id)
      if (!meta) return false
      const events = await store.read_events(session_id)
      const context = replayContext(events)
      loadConversation({ id: meta.id, title: meta.title, messages: context.messages, summary: context.summary }, events)
      return true
    },

    listSessions() {
      return store.list_sessions()
    },

    async diff(before, after) {
      return (await params.checkpoints?.diff(before, after)) ?? []
    },

    async revert(before) {
      if (busy() || !params.checkpoints) return false
      const restored = await params.checkpoints.restore(before)
      notice(restored ? "restored the files to how they were before that turn" : "could not restore the files")
      return restored
    },

    idle() {
      if (!state.running) return Promise.resolve()
      return new Promise((resolve) => state.idle_waiters.push(resolve))
    },
  }
}

function workingContext(conversation: Conversation): Message[] {
  return conversation.summary ? [renderSummary(conversation.summary), ...conversation.messages] : conversation.messages
}

// Always-allow covers one exact command for bash, and every call for other tools.
function allowKey(tool: string, input: Record<string, unknown>): string {
  return tool === "bash" ? `bash:${String(input.command)}` : tool
}

// What a client shows for a stored session: the full message history (not the
// compacted working set), tool displays by call id, turn diffs, and total usage.
function historyFrom(events: StoredEvent[]) {
  const displays: Record<string, ToolDisplay> = {}
  const diffs: TurnDiff[] = []
  let usage = EMPTY_USAGE
  for (const event of events) {
    if (event.type === "tool_display") {
      const payload = event.payload as { tool_use_id: string; display: ToolDisplay }
      displays[payload.tool_use_id] = payload.display
    }
    if (event.type === "turn_diff") diffs.push(event.payload as TurnDiff)
    if (event.type === "usage") usage = addUsage(usage, event.payload as Usage)
  }
  return { messages: replayMessages(events), displays, diffs, usage }
}

export function addUsage(total: Usage, next: Usage): Usage {
  return {
    input_tokens: total.input_tokens + next.input_tokens,
    output_tokens: total.output_tokens + next.output_tokens,
    cache_read_tokens: total.cache_read_tokens + next.cache_read_tokens,
    cache_write_tokens: total.cache_write_tokens + next.cache_write_tokens,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
