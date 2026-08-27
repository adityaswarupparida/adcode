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

async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const cwd = process.cwd()
  const store = createSqliteStore(join(homedir(), ".adcode", "sessions.db"))

  const config = await loadModelsConfig()
  const model = flagValue("--model") ?? process.env.ADCODE_MODEL ?? config.default
  // A configured model uses its full settings; any other name is an ad-hoc
  // Ollama model, so any pulled model works without a config entry.
  const provider = config.models[model] ? resolveProvider(config, model) : createOllamaProvider({ model })

  const deps = {
    provider,
    store,
    permission: createPermissionEngine(defaultPolicy, async (tool, input) => {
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

  console.log(dim(`adcode · ${model} · ${cwd}`))
  if (resumed) console.log(dim(`resumed "${resumed.title}" (${messages.length} messages)`))

  while (true) {
    const input = await rl.question("› ")
    if (!input.trim()) continue
    if (input.trim() === "/exit") break

    // Create the session lazily so its title is the first thing the user asked.
    if (!session_id) session_id = await store.create_session({ title: input.slice(0, 60), cwd })
    messages.push({ role: "user", content: [{ type: "text", text: input }] })

    // Ctrl-C aborts the in-flight turn, not the process.
    const controller = new AbortController()
    const onInterrupt = () => controller.abort()
    rl.once("SIGINT", onInterrupt)

    const result = await render(run({ session_id, messages, deps, signal: controller.signal }))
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

async function render(turn: AsyncGenerator<EngineEvent, TurnResult>) {
  let value = await turn.next()
  while (!value.done) {
    const event = value.value
    if (event.type === "text") process.stdout.write(event.text)
    if (event.type === "tool_use") console.log(dim(`\n⏺ ${event.name}(${JSON.stringify(event.input)})`))
    if (event.type === "tool_result") console.log(dim(`  ↳ ${preview(event.output, event.is_error)}`))
    if (event.type === "notice") console.log(dim(`\n· ${event.text}`))
    if (event.type === "error") console.log(red(`\n✗ ${event.kind}: ${event.message}`))
    if (event.type === "turn_end") process.stdout.write("\n")
    value = await turn.next()
  }
  return value.value
}

function preview(output: string, is_error: boolean) {
  const firstLine = output.split("\n")[0] ?? ""
  const trimmed = firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine
  return is_error ? red(trimmed) : trimmed
}

main()
