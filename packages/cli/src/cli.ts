// The terminal front end: a REPL that consumes the engine's event stream. It
// streams assistant text, prints tool calls as one-liners, and answers the
// permission prompt on stdin. It only reads events — it never reaches into the
// engine.

import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface, type Interface } from "node:readline/promises"
import {
  run,
  createPermissionEngine,
  defaultPolicy,
  resolveProvider,
  createOllamaProvider,
  ModelsConfig,
  DEFAULT_MODELS_CONFIG,
  createSqliteStore,
  createFileState,
  buildRepoMap,
  createFileLogger,
  replayContext,
  compact,
  contextBudget,
  estimateTokens,
  renderSummary,
  COMPACTION_EVENT,
  bash,
  read,
  write,
  edit,
  glob,
  grep,
  createTodoTool,
  type SessionMeta,
  type SessionStore,
  type LoopDeps,
} from "@adcode/core"
import type { Summary } from "@adcode/core"
import type { Message, EngineEvent, TurnResult } from "@adcode/protocol"
import { findJsonError, type JsonError } from "./json-error"

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`
const red = (text: string) => `\x1b[31m${text}\x1b[0m`
const cyan = (text: string) => `\x1b[36m${text}\x1b[0m`
const green = (text: string) => `\x1b[32m${text}\x1b[0m`

// A "thinking…" spinner for the gaps where the engine is busy but nothing is
// streaming yet. A no-op off a TTY so it never garbles piped output.
function createSpinner() {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  let timer: ReturnType<typeof setInterval> | undefined
  let frame = 0
  let started = 0
  return {
    start() {
      if (timer || !process.stdout.isTTY) return
      started = Date.now()
      timer = setInterval(() => {
        const elapsed = Math.floor((Date.now() - started) / 1000)
        const clock = elapsed > 0 ? ` ${elapsed}s` : ""
        process.stdout.write(`\r\x1b[2K${cyan(frames[frame++ % frames.length] ?? "")} ${dim(`thinking…${clock}`)}`)
      }, 80)
    },
    stop() {
      if (!timer) return
      clearInterval(timer)
      timer = undefined
      process.stdout.write("\r\x1b[2K")
    },
  }
}

async function main() {
  const cwd = process.cwd()
  const store = createSqliteStore(join(homedir(), ".adcode", "sessions.db"))

  const config = await loadModelsConfig()
  if (!config) {
    store.close()
    return
  }
  let model = flagValue("--model") ?? process.env.ADCODE_MODEL ?? config.default
  // A configured model uses its settings; any other name is an ad-hoc Ollama model.
  const provider = config.models[model] ? resolveProvider(config, model) : createOllamaProvider({ model })

  // Catch a missing model or a down server at the door, not on the first turn.
  const preflight = await provider.preflight?.()
  if (preflight && !preflight.ok) {
    console.log(red(preflight.message))
    store.close()
    return
  }

  const instructions = await loadInstructions(cwd)
  const repo_map = await buildRepoMap(cwd)
  // One JSONL log per launch, so a run's calls are all in one greppable file.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const logger = createFileLogger(join(homedir(), ".adcode", "logs", `${stamp}.jsonl`))

  // Everything the loop needs except the permission engine, which each renderer
  // supplies so its prompt renders in the right place.
  const baseDeps = {
    provider,
    store,
    tools: [bash, read, write, edit, glob, grep, createTodoTool()],
    cwd,
    files: createFileState(),
    instructions,
    repo_map,
    logger,
  }

  // An interactive terminal gets the Ink TUI; piped / non-TTY keeps the readline
  // renderer for scripting. The TUI is loaded lazily so it (and Ink) only load here.
  // It prints its own banner, so the header below stays on the non-TTY path.
  if (process.stdout.isTTY) {
    const { runTui } = await import("@adcode/tui")
    await runTui({ deps: baseDeps, policy: defaultPolicy, model, session: { id: undefined, messages: [], summary: null } })
    store.close()
    return
  }

  const window = provider.context_size ? ` · ${Math.round(provider.context_size / 1024)}K context` : ""
  console.log(dim(`adcode · ${model}${window} · ${cwd}`))

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const spinner = createSpinner()
  const deps = {
    ...baseDeps,
    permission: createPermissionEngine(defaultPolicy, async (tool, input) => {
      spinner.stop()
      const answer = await rl.question(dim(`allow ${tool.name}(${JSON.stringify(input)})? [y/N] `))
      return answer.trim().toLowerCase() === "y" ? "allow" : "deny"
    }),
  }

  const resumed = process.argv.includes("--resume") ? await pickSession(rl, store) : undefined
  let session_id = resumed?.id
  const restored = resumed ? replayContext(await store.read_events(resumed.id)) : { summary: null, messages: [] }
  let messages: Message[] = restored.messages
  let summary: Summary | null = restored.summary
  if (resumed) console.log(dim(`resumed "${resumed.title}" (${messages.length} messages)`))

  while (true) {
    console.log(statusLine(model, summary, messages, deps.provider.context_size))
    const input = await askLine(rl)
    if (input === null) break
    const trimmed = input.trim()
    if (trimmed === "/exit") break
    if (!trimmed) continue

    if (trimmed === "/clear") {
      session_id = undefined
      messages = []
      summary = null
      console.log(dim("context cleared — a new session starts on your next message"))
      continue
    }

    if (trimmed === "/compact") {
      ;({ messages, summary } = await runCompact(deps, session_id, messages, summary, spinner))
      continue
    }

    if (trimmed === "/help") {
      const commands: [string, string][] = [
        ["/help", "show this help"],
        ["/clear", "clear the context and start a new session"],
        ["/compact", "fold the history into a summary"],
        ["/model", "list models, or /model <name> to switch"],
        ["/sessions", "list recent sessions"],
        ["/resume", "resume a previous session"],
        ["/exit", "exit"],
      ]
      console.log("")
      for (const [name, description] of commands)
        console.log(`  ${cyan(name.padEnd(10))} ${dim(description)}`)
      console.log("")
      continue
    }

    if (trimmed === "/model" || trimmed.startsWith("/model ")) {
      const name = trimmed.slice("/model".length).trim()
      if (!name) {
        listModels(config, model)
        continue
      }
      // Same config-vs-ad-hoc resolution as startup.
      const next = config.models[name] ? resolveProvider(config, name) : createOllamaProvider({ model: name })
      const check = await next.preflight?.()
      if (check && !check.ok) {
        console.log(red(check.message))
        continue
      }
      deps.provider = next
      model = name
      const win = next.context_size ? ` · ${Math.round(next.context_size / 1024)}K context` : ""
      console.log(dim(`switched to ${model}${win}`))
      continue
    }

    if (trimmed === "/sessions") {
      await listRecentSessions(store)
      continue
    }

    if (trimmed === "/resume") {
      const picked = await pickSession(rl, store)
      if (picked) {
        session_id = picked.id
        ;({ messages, summary } = replayContext(await store.read_events(picked.id)))
        console.log(dim(`resumed "${picked.title}" (${messages.length} messages)`))
      }
      continue
    }

    // Create the session lazily so its title is the first thing the user asked.
    if (!session_id) session_id = await store.create_session({ title: input.slice(0, 60), cwd })
    // Persist the user turn so replay (and any compaction during it) sees it.
    const user_message: Message = { role: "user", content: [{ type: "text", text: input }] }
    await store.append_event(session_id, "message", user_message)
    messages.push(user_message)

    // Ctrl-C aborts the in-flight turn, not the process.
    const controller = new AbortController()
    const onInterrupt = () => controller.abort()
    rl.once("SIGINT", onInterrupt)

    let result: TurnResult
    try {
      result = await render(run({ session_id, messages, summary, deps, signal: controller.signal }), spinner)
    } catch (error) {
      // A stray throw (e.g. an abort during compaction) must not crash the REPL.
      spinner.stop()
      if (controller.signal.aborted) result = { reason: "aborted" }
      else {
        console.log(red(`\n✗ ${error instanceof Error ? error.message : String(error)}`))
        result = { reason: "error", error: "unknown" }
      }
    } finally {
      rl.off("SIGINT", onInterrupt)
    }

    // Carry forward exactly what the store recorded for the turn, including any
    // compaction boundary written during it.
    const next = replayContext(await store.read_events(session_id))
    messages = next.messages
    summary = next.summary

    if (result.reason === "aborted") console.log(dim("\n[interrupted]"))
  }

  rl.close()
  store.close()
}

// Load AGENTS.md standing instructions from the working directory. They ride in
// every request and never compact, so warn when they take a large bite of the
// window (~4K tokens ≈ 16K chars).
async function loadInstructions(cwd: string): Promise<string | undefined> {
  const file = Bun.file(join(cwd, "AGENTS.md"))
  if (!(await file.exists())) return undefined
  const text = (await file.text()).trim()
  if (!text) return undefined
  if (text.length > 16_384) {
    console.log(dim(`note: AGENTS.md is ~${Math.round(text.length / 4096)}K tokens and stays in context every turn`))
  }
  return text
}

// Force a compaction on demand (/compact): fold the history into the summary and
// record the boundary, so the next turn starts from a small floor.
async function runCompact(
  deps: LoopDeps,
  session_id: string | undefined,
  messages: Message[],
  summary: Summary | null,
  spinner: Spinner,
): Promise<{ messages: Message[]; summary: Summary | null }> {
  if (!session_id) {
    console.log(dim("nothing to compact yet"))
    return { messages, summary }
  }
  const budget = contextBudget(deps)
  if (!budget) {
    console.log(dim("compaction is unavailable for this provider"))
    return { messages, summary }
  }
  const pinned = summary?.pinned ?? firstUserText(messages)
  spinner.start()
  const result = await compact(deps.provider, summary, messages, budget, pinned, new AbortController().signal)
  spinner.stop()
  if (!result) {
    console.log(dim("not enough history to compact"))
    return { messages, summary }
  }
  await deps.store.append_event(session_id, COMPACTION_EVENT, { summary: result.summary, kept: result.messages })
  console.log(dim("compacted context"))
  return { messages: result.messages, summary: result.summary }
}

function firstUserText(messages: Message[]): string {
  for (const message of messages) {
    if (message.role !== "user") continue
    const block = message.content.find((item) => item.type === "text")
    if (block && block.type === "text") return block.text
  }
  return ""
}

// Load the model registry from ~/.adcode/models.json. A missing file uses the
// built-in default; a broken one is reported and returns undefined so the caller
// exits, rather than a silent fallback that hides the user's real config.
async function loadModelsConfig(): Promise<ModelsConfig | undefined> {
  const path = join(homedir(), ".adcode", "models.json")
  const file = Bun.file(path)
  if (!(await file.exists())) return DEFAULT_MODELS_CONFIG

  const text = await file.text()
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    console.log(red(`invalid JSON in ${path}`))
    const problem = findJsonError(text)
    if (problem) printJsonError(problem)
    else console.log(red(`  ${error instanceof Error ? error.message : String(error)}`))
    return undefined
  }

  const parsed = ModelsConfig.safeParse(raw)
  if (!parsed.success) {
    console.log(red(`invalid models.json (${path})`))
    // Name the key each problem is about; a bare "Invalid option" leaves the user hunting.
    for (const issue of parsed.error.issues) {
      const where = issue.path.join(".")
      console.log(red(`  ${where ? `${where}: ` : ""}${issue.message}`))
    }
    return undefined
  }
  return parsed.data
}

function printJsonError(problem: JsonError) {
  const gutter = String(problem.line)
  const caret = `${problem.source_line.slice(0, problem.column - 1).replace(/[^\t]/g, " ")}^`
  console.log(red(`  line ${problem.line}, column ${problem.column}: ${problem.message}`))
  console.log(`${dim(`  ${gutter} │ `)}${problem.source_line}`)
  console.log(`${dim(`  ${" ".repeat(gutter.length)} │ `)}${red(caret)}`)
}

function flagValue(flag: string) {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}

// Read one line, returning null when the input closes (EOF / Ctrl-D) so the
// REPL exits instead of throwing on a closed readline.
async function askLine(rl: Interface): Promise<string | null> {
  try {
    return await rl.question("› ")
  } catch {
    return null
  }
}

// Print the configured models grouped under their provider, marking the current one.
function listModels(config: ModelsConfig, current: string) {
  const byProvider = new Map<string, string[]>()
  for (const [name, model] of Object.entries(config.models)) {
    byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), name])
  }
  console.log("")
  for (const [provider, names] of byProvider) {
    console.log(dim(provider))
    for (const name of names.sort()) console.log(name === current ? cyan(`  ● ${name}`) : dim(`    ${name}`))
  }
  console.log("")
}

// Newest first, numbered for selection; returns the list so a caller can resolve
// a picked number against it.
async function listRecentSessions(store: SessionStore): Promise<SessionMeta[]> {
  const sessions = (await store.list_sessions()).slice(0, 10)
  if (sessions.length === 0) {
    console.log(dim("no sessions yet"))
    return []
  }
  console.log(dim("recent sessions:"))
  sessions.forEach((session, index) => console.log(dim(`  ${index + 1}. ${session.title}`)))
  return sessions
}

async function pickSession(rl: Interface, store: SessionStore): Promise<SessionMeta | undefined> {
  const sessions = await listRecentSessions(store)
  if (sessions.length === 0) return undefined
  const answer = await rl.question(dim("resume which? [1] "))
  const choice = (Number.parseInt(answer.trim(), 10) || 1) - 1
  return sessions[choice] ?? sessions[0]
}

type Spinner = ReturnType<typeof createSpinner>

async function render(turn: AsyncGenerator<EngineEvent, TurnResult>, spinner: Spinner) {
  // The spinner clears its whole line when it stops, so it may only run when the
  // cursor sits on a clean line — never mid-stream, where it would erase text.
  let line_clean = true
  let thinking = false
  spinner.start()
  let value = await turn.next()
  while (!value.done) {
    spinner.stop()
    const event = value.value

    // Start the answer on its own line so it doesn't run on from the reasoning.
    if (thinking && event.type === "text") process.stdout.write("\n")
    thinking = event.type === "thinking"

    switch (event.type) {
      case "thinking":
        process.stdout.write(dim(event.text))
        line_clean = false
        break
      case "text":
        process.stdout.write(event.text)
        line_clean = false
        break
      case "tool_use":
        // Show edits and writes as a +/- diff so the change is legible before it
        // runs; other tools print their arguments as a one-liner.
        if (event.name === "edit" || event.name === "write") renderDiff(event.name, event.input)
        else console.log(dim(`\n⏺ ${event.name}(${JSON.stringify(event.input)})`))
        line_clean = true
        break
      case "tool_result":
        console.log(dim(`  ↳ ${preview(event.output, event.is_error)}`))
        line_clean = true
        break
      case "notice":
        console.log(dim(`\n· ${event.text}`))
        line_clean = true
        break
      case "error":
        console.log(red(`\n✗ ${event.message}`))
        line_clean = true
        break
      case "turn_end":
        process.stdout.write("\n")
        console.log(dim(`  ${formatDuration(event.duration_ms)} · ${formatTokens(event.tokens)} tokens`))
        line_clean = true
        break
      default:
        // message, turn_start, permission: nothing to render, cursor unchanged
        break
    }

    if (line_clean) spinner.start()
    value = await turn.next()
  }
  spinner.stop()
  return value.value
}

const MAX_DIFF_LINES = 30

// Render an edit or write as a +/- diff: an edit shows old_string removed and
// new_string added; a write has no prior content, so its content is all added.
function renderDiff(name: string, input: Record<string, unknown>) {
  const path = typeof input.path === "string" ? input.path : ""
  console.log(dim(`\n⏺ ${name} ${path}`))
  if (name === "edit") {
    printDiffSide(input.old_string, "-", red)
    printDiffSide(input.new_string, "+", green)
  } else {
    printDiffSide(input.content, "+", green)
  }
}

function printDiffSide(value: unknown, marker: string, color: (text: string) => string) {
  const lines = (typeof value === "string" ? value : "").split("\n")
  for (const line of lines.slice(0, MAX_DIFF_LINES)) console.log(color(`  ${marker} ${line}`))
  if (lines.length > MAX_DIFF_LINES) console.log(dim(`  … ${lines.length - MAX_DIFF_LINES} more`))
}

function preview(output: string, is_error: boolean) {
  const firstLine = output.split("\n")[0] ?? ""
  const trimmed = firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine
  return is_error ? red(trimmed) : trimmed
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : `${tokens}`
}

// A one-line status shown before each prompt: the active model and how full the
// context is against the model's window.
function statusLine(model: string, summary: Summary | null, messages: Message[], window?: number): string {
  const used = estimateTokens(summary ? [renderSummary(summary), ...messages] : messages)
  if (!window) return dim(`${model} · ${formatTokens(used)} tokens`)
  return dim(`${model} · ${formatTokens(used)}/${Math.round(window / 1024)}K (${Math.round((used / window) * 100)}% used)`)
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

main()
