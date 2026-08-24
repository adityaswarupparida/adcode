// The terminal front end: a REPL that consumes the engine's event stream. It
// streams assistant text, prints tool calls as one-liners, and answers the
// permission prompt on stdin. It only reads events — it never reaches into the
// engine.

import { createInterface } from "node:readline/promises"
import {
  run,
  createPermissionEngine,
  defaultPolicy,
  createOllamaProvider,
  createMemoryStore,
  createFileState,
  bash,
  read,
  write,
  edit,
  glob,
  grep,
} from "@adcode/core"
import type { Message, EngineEvent, TurnResult } from "@adcode/protocol"

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`
const red = (text: string) => `\x1b[31m${text}\x1b[0m`

async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const model = process.env.ADCODE_MODEL ?? "qwen2.5"
  const cwd = process.cwd()

  const deps = {
    provider: createOllamaProvider({ model }),
    store: createMemoryStore(),
    permission: createPermissionEngine(defaultPolicy, async (tool, input) => {
      const answer = await rl.question(dim(`allow ${tool.name}(${JSON.stringify(input)})? [y/N] `))
      return answer.trim().toLowerCase() === "y" ? "allow" : "deny"
    }),
    tools: [bash, read, write, edit, glob, grep],
    cwd,
    files: createFileState(),
  }

  const session_id = await deps.store.create_session({ title: "cli", cwd })
  console.log(dim(`adcode · ${model} · ${cwd}`))
  const messages: Message[] = []

  while (true) {
    const input = await rl.question("› ")
    if (!input.trim()) continue
    if (input.trim() === "/exit") break

    messages.push({ role: "user", content: [{ type: "text", text: input }] })

    // Ctrl-C aborts the in-flight turn, not the process.
    const controller = new AbortController()
    const onInterrupt = () => controller.abort()
    rl.once("SIGINT", onInterrupt)

    const turn = run({ session_id, messages, deps, signal: controller.signal })
    const result = await render(turn)
    rl.off("SIGINT", onInterrupt)

    // Carry the turn's messages forward by replaying what the store recorded.
    const events = await deps.store.read_events(session_id)
    messages.length = 0
    for (const event of events) if (event.type === "message") messages.push(event.payload as Message)

    if (result.reason === "aborted") console.log(dim("\n[interrupted]"))
  }

  rl.close()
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
