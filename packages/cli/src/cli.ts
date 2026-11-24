// The terminal entry point. It wires a session controller and hands it to a front
// end: the Ink TUI on a terminal, a line REPL when piped, or a headless `-p` run.
// Front ends only send commands and render events; the controller owns the session.

import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface, type Interface } from "node:readline/promises"
import {
  createSessionController,
  providerFor,
  ModelsConfig,
  DEFAULT_MODELS_CONFIG,
  createSqliteStore,
  createFileState,
  buildRepoMap,
  createFileLogger,
  openCheckpoints,
  bash,
  read,
  write,
  edit,
  glob,
  grep,
  createTodoTool,
  type SessionController,
  type SessionMeta,
} from "@adcode/core"
import { PERMISSION_MODES, type PermissionMode, type SessionEvent } from "@adcode/protocol"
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

type Spinner = ReturnType<typeof createSpinner>

async function main() {
  const cwd = process.cwd()
  const store = createSqliteStore(join(homedir(), ".adcode", "sessions.db"))

  const config = await loadModelsConfig()
  const mode = parseMode(flagValue("--mode"))
  if (!config || !mode) {
    store.close()
    return
  }
  const model = flagValue("--model") ?? process.env.ADCODE_MODEL ?? config.default
  const prompt = await headlessPrompt()
  const show_thinking = process.argv.includes("--thinking")
  // Someone at the keyboard can interrupt, so only an unattended -p run gets a default cap.
  const max_turns = Number(flagValue("--max-turns")) || (prompt === undefined ? undefined : HEADLESS_MAX_TURNS)
  const provider = providerFor(config, model)

  // Catch a missing model or a down server at the door, not on the first turn.
  const preflight = await provider.preflight?.()
  if (preflight && !preflight.ok) {
    console.log(red(preflight.message))
    store.close()
    return
  }

  // One JSONL log per launch, so a run's calls are all in one greppable file.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const controller = createSessionController({
    deps: {
      store,
      tools: [bash, read, write, edit, glob, grep, createTodoTool()],
      cwd,
      files: createFileState(),
      instructions: await loadInstructions(cwd),
      repo_map: await buildRepoMap(cwd),
      logger: createFileLogger(join(homedir(), ".adcode", "logs", `${stamp}.jsonl`)),
    },
    models: config,
    model,
    provider,
    mode,
    max_turns,
    checkpoints: await openCheckpoints(cwd),
  })

  if (prompt !== undefined) {
    process.exitCode = await runHeadless(controller, prompt, process.argv.includes("--json"))
    store.close()
    return
  }

  // An interactive terminal gets the Ink TUI, loaded lazily so Ink only loads here.
  // Until it has a picker, --resume there continues the most recent session.
  if (process.stdout.isTTY) {
    const latest = process.argv.includes("--resume")
      ? (await controller.listSessions()).find((session) => session.cwd === cwd)
      : undefined
    const { runTui } = await import("@adcode/tui")
    const { createLocalVoice } = await import("@adcode/voice")
    const voice = createLocalVoice(controller)
    await runTui({ controller, resume: latest?.id, show_thinking, voice, start_voice: process.argv.includes("--voice") })
    store.close()
    return
  }

  await runRepl(controller, config, { show_thinking })
  store.close()
}

const HEADLESS_MAX_TURNS = 100

// The prompt for a headless run: `-p "task"`, or piped stdin after a bare `-p`.
async function headlessPrompt(): Promise<string | undefined> {
  const index = process.argv.indexOf("-p")
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (value && !value.startsWith("--")) return value
  return process.stdin.isTTY ? "" : await Bun.stdin.text()
}

// Runs one prompt to completion with no one to ask: permission asks are denied,
// so a run that needs edits or bash must pass --mode. Text goes to stdout and
// progress to stderr; --json prints every event as a line of JSON instead.
// Returns the process exit code.
async function runHeadless(controller: SessionController, prompt: string, json: boolean): Promise<number> {
  if (!prompt.trim()) {
    console.error(red("-p needs a prompt: adcode -p \"task\", or pipe one in"))
    return 2
  }
  let failed = false
  controller.subscribe((event) => {
    if (event.type === "permission_request") controller.resolvePermission(event.id, "deny")
    if (event.type === "error" || (event.type === "turn_end" && event.reason === "error")) failed = true
    if (json) return void process.stdout.write(`${JSON.stringify(event)}\n`)

    if (event.type === "text") process.stdout.write(event.text)
    if (event.type === "tool_use") process.stderr.write(dim(`⏺ ${event.name}(${JSON.stringify(event.input)})\n`))
    if (event.type === "permission_request") {
      process.stderr.write(red(`✗ denied ${event.tool}: pass --mode accept_edits or --mode full_access to allow it\n`))
    }
    if (event.type === "notice") process.stderr.write(dim(`· ${event.text}\n`))
    if (event.type === "error") process.stderr.write(red(`✗ ${event.message}\n`))
  })
  controller.send(prompt)
  await controller.idle()
  if (!json) process.stdout.write("\n")
  return failed ? 1 : 0
}

// The line REPL, for a non-TTY stdin/stdout.
// What the REPL shows that a command can change mid-session.
type View = { show_thinking: boolean }

async function runRepl(controller: SessionController, config: ModelsConfig, view: View) {
  const state = controller.state()
  const window = state.context_size ? ` · ${Math.round(state.context_size / 1024)}K context` : ""
  console.log(dim(`adcode · ${state.model}${window} · ${process.cwd()}`))

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const spinner = createSpinner()
  controller.subscribe(createRenderer(spinner, view))
  // A permission ask arrives mid-turn; answering it resumes the turn.
  controller.subscribe((event) => {
    if (event.type !== "permission_request") return
    spinner.stop()
    void rl.question(dim(`allow ${event.tool}(${JSON.stringify(event.input)})? [y]es / [a]lways / [N]o `)).then((answer) => {
      const choice = answer.trim().toLowerCase()
      controller.resolvePermission(event.id, choice === "y" ? "allow" : choice === "a" ? "always" : "deny")
    })
  })

  if (process.argv.includes("--resume")) await pickAndResume(rl, controller)

  while (true) {
    console.log(statusLine(controller))
    const input = await askLine(rl)
    if (input === null) break
    const trimmed = input.trim()
    if (trimmed === "/exit") break
    if (!trimmed) continue
    if (trimmed.startsWith("/")) {
      await runCommand(trimmed, controller, config, rl, spinner, view)
      continue
    }

    // Ctrl-C interrupts the turn, not the process.
    const onInterrupt = () => controller.interrupt()
    rl.once("SIGINT", onInterrupt)
    spinner.start()
    controller.send(input)
    await controller.idle()
    spinner.stop()
    rl.off("SIGINT", onInterrupt)
  }
  rl.close()
}

const COMMANDS: [string, string][] = [
  ["/help", "show this help"],
  ["/clear", "clear the context and start a new session"],
  ["/compact", "fold the history into a summary"],
  ["/model", "list models, or /model <name> to switch"],
  ["/mode", `show the permission mode, or /mode <${PERMISSION_MODES.join("|")}>`],
  ["/thinking", "show or hide the model's reasoning"],
  ["/sessions", "list recent sessions"],
  ["/resume", "resume a previous session"],
  ["/exit", "exit"],
]

async function runCommand(
  command: string,
  controller: SessionController,
  config: ModelsConfig,
  rl: Interface,
  spinner: Spinner,
  view: View,
) {
  const [name = "", ...rest] = command.split(/\s+/)
  const argument = rest.join(" ")
  if (name === "/help") {
    console.log("")
    for (const [command_name, description] of COMMANDS) console.log(`  ${cyan(command_name.padEnd(10))} ${dim(description)}`)
    return console.log("")
  }
  if (name === "/clear") return controller.clear()
  if (name === "/compact") {
    spinner.start()
    await controller.compact()
    return spinner.stop()
  }
  if (name === "/model") {
    if (!argument) return listModels(config, controller.state().model)
    return void (await controller.setModel(argument))
  }
  if (name === "/mode") {
    if (!argument) return console.log(dim(`permission mode: ${controller.state().mode}`))
    const mode = parseMode(argument)
    if (mode) controller.setMode(mode)
    return
  }
  if (name === "/thinking") {
    view.show_thinking = !view.show_thinking
    return console.log(dim(view.show_thinking ? "reasoning shown" : "reasoning hidden"))
  }
  if (name === "/sessions") return void (await listRecentSessions(controller))
  if (name === "/resume") return pickAndResume(rl, controller)
  console.log(dim(`unknown command ${name} — /help lists them`))
}

// Prints engine and session events as they stream, keeping the spinner off any
// line that has text on it.
function createRenderer(spinner: Spinner, view: View) {
  // The spinner clears its whole line when it stops, so it may only run when the
  // cursor sits on a clean line — never mid-stream, where it would erase text.
  let line_clean = true
  let thinking = false
  return (event: SessionEvent) => {
    // Hidden reasoning leaves the spinner running, which already reads "thinking…".
    if (event.type === "thinking" && !view.show_thinking) return
    spinner.stop()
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
        if (event.reason === "aborted") console.log(dim("[interrupted]"))
        console.log(dim(`  ${formatDuration(event.duration_ms)} · ${formatTokens(event.tokens)} tokens`))
        line_clean = true
        break
      case "turn_diff":
        console.log(dim(`  changed ${describeChanges(event.files)}`))
        line_clean = true
        break
      case "queue":
        if (event.items.length > 0) console.log(dim(`  queued: ${event.items.length}`))
        line_clean = true
        break
      case "session":
        console.log(dim(event.id ? `resumed "${event.title}" (${event.messages.length} messages)` : "context cleared — a new session starts on your next message"))
        line_clean = true
        break
      case "model":
        console.log(dim(`switched to ${event.name}${event.context_size ? ` · ${Math.round(event.context_size / 1024)}K context` : ""}`))
        line_clean = true
        break
      case "mode":
        console.log(dim(`permission mode: ${event.mode}`))
        line_clean = true
        break
      default:
        // Nothing to print; the cursor is where it was.
        break
    }
    if (line_clean && event.type !== "status") spinner.start()
    if (event.type === "status" && !event.running) spinner.stop()
  }
}

function describeChanges(files: { path: string; added: number; removed: number }[]): string {
  const added = files.reduce((total, file) => total + file.added, 0)
  const removed = files.reduce((total, file) => total + file.removed, 0)
  return `${files.length} file${files.length === 1 ? "" : "s"} (${green(`+${added}`)} ${red(`-${removed}`)})`
}

function parseMode(value: string | undefined): PermissionMode | undefined {
  if (value === undefined) return "ask"
  const mode = PERMISSION_MODES.find((candidate) => candidate === value)
  if (!mode) console.log(red(`unknown permission mode '${value}' — use one of ${PERMISSION_MODES.join(", ")}`))
  return mode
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
async function listRecentSessions(controller: SessionController): Promise<SessionMeta[]> {
  const sessions = (await controller.listSessions()).slice(0, 10)
  if (sessions.length === 0) {
    console.log(dim("no sessions yet"))
    return []
  }
  console.log(dim("recent sessions:"))
  sessions.forEach((session, index) => console.log(dim(`  ${index + 1}. ${session.title}`)))
  return sessions
}

async function pickAndResume(rl: Interface, controller: SessionController) {
  const sessions = await listRecentSessions(controller)
  if (sessions.length === 0) return
  const answer = await rl.question(dim("resume which? [1] "))
  const choice = (Number.parseInt(answer.trim(), 10) || 1) - 1
  const picked = sessions[choice] ?? sessions[0]
  if (picked) await controller.resume(picked.id)
}

const MAX_DIFF_LINES = 30

// An edit shows old_string removed and new_string added; a write has no prior
// content, so its content is all added.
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

// A one-line status shown before each prompt: the active model, the permission
// mode when it isn't the default, and how full the context is.
function statusLine(controller: SessionController): string {
  const state = controller.state()
  const mode = state.mode === "ask" ? "" : ` · ${state.mode}`
  const used = state.context_tokens
  if (!state.context_size) return dim(`${state.model}${mode} · ${formatTokens(used)} tokens`)
  const window = Math.round(state.context_size / 1024)
  return dim(`${state.model}${mode} · ${formatTokens(used)}/${window}K (${Math.round((used / state.context_size) * 100)}% used)`)
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

main()
