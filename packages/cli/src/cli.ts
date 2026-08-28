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
  replayMessages,
  bash,
  read,
  write,
  edit,
  glob,
  grep,
  type SessionMeta,
  type SessionStore,
} from "@adcode/core"
import type { Message, EngineEvent, TurnResult } from "@adcode/protocol"

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`
const red = (text: string) => `\x1b[31m${text}\x1b[0m`
const cyan = (text: string) => `\x1b[36m${text}\x1b[0m`

// A "thinking…" spinner for the gaps where the engine is busy but nothing is
// streaming yet. A no-op off a TTY so it never garbles piped output.
function createSpinner() {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  let timer: ReturnType<typeof setInterval> | undefined
  let frame = 0
  return {
    start() {
      if (timer || !process.stdout.isTTY) return
      timer = setInterval(() => {
        process.stdout.write(`\r\x1b[2K${cyan(frames[frame++ % frames.length] ?? "")} ${dim("thinking…")}`)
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
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const cwd = process.cwd()
  const store = createSqliteStore(join(homedir(), ".adcode", "sessions.db"))
  const spinner = createSpinner()

  const config = await loadModelsConfig()
  const model = flagValue("--model") ?? process.env.ADCODE_MODEL ?? config.default
  // A configured model uses its settings; any other name is an ad-hoc Ollama model.
  const provider = config.models[model] ? resolveProvider(config, model) : createOllamaProvider({ model })

  // Catch a missing model or a down server at the door, not on the first turn.
  const preflight = await provider.preflight?.()
  if (preflight && !preflight.ok) {
    console.log(red(preflight.message))
    rl.close()
    store.close()
    return
  }

  const deps = {
    provider,
    store,
    permission: createPermissionEngine(defaultPolicy, async (tool, input) => {
      spinner.stop()
      const answer = await rl.question(dim(`allow ${tool.name}(${JSON.stringify(input)})? [y/N] `))
      return answer.trim().toLowerCase() === "y" ? "allow" : "deny"
    }),
    tools: [bash, read, write, edit, glob, grep],
    cwd,
    files: createFileState(),
  }

  const resumed = process.argv.includes("--resume") ? await pickSession(rl, store) : undefined
  let session_id = resumed?.id
  const messages: Message[] = resumed ? replayMessages(await store.read_events(resumed.id)) : []

  const window = provider.context_size ? ` · ${Math.round(provider.context_size / 1024)}K ctx` : ""
  console.log(dim(`adcode · ${model}${window} · ${cwd}`))
  if (resumed) console.log(dim(`resumed "${resumed.title}" (${messages.length} messages)`))

  while (true) {
    const input = await askLine(rl)
    if (input === null || input.trim() === "/exit") break
    if (!input.trim()) continue

    // Create the session lazily so its title is the first thing the user asked.
    if (!session_id) session_id = await store.create_session({ title: input.slice(0, 60), cwd })
    messages.push({ role: "user", content: [{ type: "text", text: input }] })

    // Ctrl-C aborts the in-flight turn, not the process.
    const controller = new AbortController()
    const onInterrupt = () => controller.abort()
    rl.once("SIGINT", onInterrupt)

    const result = await render(run({ session_id, messages, deps, signal: controller.signal }), spinner)
    rl.off("SIGINT", onInterrupt)

    // Carry forward exactly what the store recorded for the turn.
    messages.length = 0
    messages.push(...replayMessages(await store.read_events(session_id)))

    if (result.reason === "aborted") console.log(dim("\n[interrupted]"))
  }

  rl.close()
  store.close()
}

// Load the model registry from ~/.adcode/models.json, falling back to the
// built-in default when the file is absent or invalid.
async function loadModelsConfig() {
  const file = Bun.file(join(homedir(), ".adcode", "models.json"))
  if (!(await file.exists())) return DEFAULT_MODELS_CONFIG
  const parsed = ModelsConfig.safeParse(await file.json())
  if (!parsed.success) {
    console.log(red(`invalid models.json: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`))
    return DEFAULT_MODELS_CONFIG
  }
  return parsed.data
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

async function pickSession(rl: Interface, store: SessionStore): Promise<SessionMeta | undefined> {
  const sessions = (await store.list_sessions()).slice(0, 10)
  if (sessions.length === 0) {
    console.log(dim("no sessions to resume"))
    return undefined
  }
  console.log(dim("recent sessions:"))
  sessions.forEach((session, index) => console.log(dim(`  ${index + 1}. ${session.title}`)))
  const answer = await rl.question(dim("resume which? [1] "))
  const choice = (Number.parseInt(answer.trim(), 10) || 1) - 1
  return sessions[choice] ?? sessions[0]
}

type Spinner = ReturnType<typeof createSpinner>

async function render(turn: AsyncGenerator<EngineEvent, TurnResult>, spinner: Spinner) {
  // The spinner clears its whole line when it stops, so it may only run when the
  // cursor sits on a clean line — never mid-stream, where it would erase text.
  let line_clean = true
  spinner.start()
  let value = await turn.next()
  while (!value.done) {
    spinner.stop()
    const event = value.value

    switch (event.type) {
      case "text":
        process.stdout.write(event.text)
        line_clean = false
        break
      case "tool_use":
        console.log(dim(`\n⏺ ${event.name}(${JSON.stringify(event.input)})`))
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

function preview(output: string, is_error: boolean) {
  const firstLine = output.split("\n")[0] ?? ""
  const trimmed = firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine
  return is_error ? red(trimmed) : trimmed
}

main()
