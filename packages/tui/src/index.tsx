// The Ink renderer. It sends commands to a session controller and renders the
// events it emits; the session itself lives in the controller.

import { memo, useEffect, useMemo, useRef, useState } from "react"
import { render, Box, Static, Text, useApp, useInput, useStdout } from "ink"
import type { SessionController } from "@adcode/core"
import type { Message, SessionEvent } from "@adcode/protocol"

// `resume` is a session to load once the TUI is listening, so its history shows.
export type RunTuiParams = { controller: SessionController; resume?: string }

// One finished line of the transcript. The live streaming text is separate.
type Block =
  | { id: number; kind: "user" | "assistant" | "thinking" | "notice" | "error"; text: string }
  | { id: number; kind: "tool"; name: string; input: unknown }
  | { id: number; kind: "result"; text: string; is_error: boolean }
  | { id: number; kind: "stat"; duration_ms: number; tokens: number }

type PendingAsk = { id: string; tool: string; input: Record<string, unknown> }

// Omit over a union keeps each variant's own fields (a plain Omit collapses to the
// shared ones), so a block can be pushed without its id.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type NewBlock = DistributiveOmit<Block, "id">

// What <Static> prints, in order: the wordmark once, then every finished block.
type HistoryItem = { kind: "banner" } | Block

// The brand accent, used for chrome only (wordmark, prompt caret, spinner, the
// user's own lines). Status stays on named red/yellow so it honours the user's
// terminal theme and never blends into the accent.
const ACCENT = "#22C55E"

export async function runTui(params: RunTuiParams): Promise<void> {
  const app = render(<App {...params} />)
  await app.waitUntilExit()
}

export function App({ controller, resume }: RunTuiParams) {
  const { exit } = useApp()
  const [blocks, setBlocks] = useState<Block[]>([])
  const [live, setLive] = useState<{ text: string; thinking: string }>({ text: "", thinking: "" })
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(controller.state().running)
  const [pending, setPending] = useState<PendingAsk[]>([])
  const [queue, setQueue] = useState<string[]>([])
  // Bumped on events that change controller state (model, mode, context), so the footer re-reads it.
  const [, setRevision] = useState(0)

  const nextId = useRef(0)
  const { stdout } = useStdout()

  // Spinner + elapsed timer for the activity line, ticking only while a turn runs.
  const [tick, setTick] = useState(0)
  const startedAt = useRef(0)
  useEffect(() => {
    if (!busy) return
    startedAt.current = Date.now()
    setTick(0)
    const id = setInterval(() => setTick((t) => t + 1), 100)
    return () => clearInterval(id)
  }, [busy])

  useEffect(() => {
    const push = (...items: NewBlock[]) =>
      setBlocks((prev) => [...prev, ...items.map((item) => ({ ...item, id: nextId.current++ }) as Block)])
    // Streaming reasoning and text accumulate here, and each is kept as a block once
    // something else starts: reasoning when the answer begins, both at a tool call,
    // a notice, or the end of the turn.
    let text = ""
    let thinking = ""
    const flushThinking = () => {
      if (thinking.trim()) push({ kind: "thinking", text: thinking.trim() })
      thinking = ""
    }
    const flushText = () => {
      flushThinking()
      if (text.trim()) push({ kind: "assistant", text: text.trim() })
      text = ""
      setLive({ text: "", thinking: "" })
    }

    const onEvent = (event: SessionEvent) => {
      switch (event.type) {
        // Thinking arrives as per-token deltas: accumulate and show the whole chain
        // as it streams (Ink wraps it), so the start never scrolls out of view.
        case "thinking":
          thinking += event.text
          return setLive((current) => ({ ...current, thinking }))
        case "text":
          flushThinking()
          text += event.text
          return setLive({ text, thinking: "" })
        case "user":
          return push({ kind: "user", text: event.text })
        case "tool_use":
          flushText()
          return push({ kind: "tool", name: event.name, input: event.input })
        case "tool_result": {
          const display = event.display
          const summary = display?.kind === "diff" ? `${display.path} +${display.added} -${display.removed}` : preview(event.output)
          return push({ kind: "result", text: event.is_error ? preview(event.output) : summary, is_error: event.is_error })
        }
        case "notice":
          flushText()
          return push({ kind: "notice", text: event.text })
        case "error":
          flushText()
          return push({ kind: "error", text: event.message })
        case "turn_end":
          flushText()
          if (event.reason === "aborted") push({ kind: "notice", text: "interrupted" })
          return push({ kind: "stat", duration_ms: event.duration_ms, tokens: event.tokens })
        case "turn_diff": {
          const added = event.files.reduce((total, file) => total + file.added, 0)
          const removed = event.files.reduce((total, file) => total + file.removed, 0)
          const count = event.files.length
          return push({ kind: "notice", text: `changed ${count} file${count === 1 ? "" : "s"} (+${added} -${removed})` })
        }
        case "permission_request":
          return setPending((current) => [...current, { id: event.id, tool: event.tool, input: event.input }])
        case "permission_resolved":
          return setPending((current) => current.filter((ask) => ask.id !== event.id))
        case "queue":
          return setQueue(event.items)
        case "status":
          flushText()
          setBusy(event.running)
          return setRevision((revision) => revision + 1)
        // <Static> can't erase what it printed, so a loaded session is appended
        // under a divider rather than replacing the screen.
        case "session":
          flushText()
          push(
            { kind: "notice", text: event.id ? `resumed "${event.title}"` : "context cleared — a new session starts on your next message" },
            ...historyBlocks(event.messages),
          )
          return setRevision((revision) => revision + 1)
        case "model":
          push({ kind: "notice", text: `switched to ${event.name}` })
          return setRevision((revision) => revision + 1)
        case "mode":
          push({ kind: "notice", text: `permission mode: ${event.mode}` })
          return setRevision((revision) => revision + 1)
      }
    }
    return controller.subscribe(onEvent)
  }, [controller])

  // Runs after the subscription above, so the loaded history reaches the transcript.
  useEffect(() => {
    if (resume) void controller.resume(resume)
  }, [controller, resume])

  const ask = pending[0]
  // The highlighted option in the permission box, back on "Yes" for each new ask.
  const [choice, setChoice] = useState(0)
  useEffect(() => setChoice(0), [ask?.id])

  useInput((ch, key) => {
    // Permission box: arrows move, enter picks, 1-3 pick directly, esc is no.
    if (ask) {
      if (key.ctrl && ch === "c") return controller.interrupt()
      if (key.upArrow) return setChoice((current) => (current + ANSWERS.length - 1) % ANSWERS.length)
      if (key.downArrow || key.tab) return setChoice((current) => (current + 1) % ANSWERS.length)
      const picked = key.escape ? ANSWERS.indexOf("deny") : key.return ? choice : Number(ch) - 1
      const answer = ANSWERS[picked]
      if (answer) controller.resolvePermission(ask.id, answer)
      return
    }
    if (key.ctrl && ch === "c") {
      if (busy) controller.interrupt()
      else exit()
      return
    }
    if (key.return) {
      const text = input.trim()
      setInput("")
      if (!text) return
      if (text === "/exit") return exit()
      if (text === "/clear") return controller.clear()
      // Sent mid-turn, a message queues and runs once the turn ends.
      controller.send(text)
      return
    }
    if (key.backspace || key.delete) return setInput((s) => s.slice(0, -1))
    if (ch && !key.ctrl && !key.meta) setInput((s) => s + ch)
  })

  const state = controller.state()
  const cols = stdout?.columns ?? 80
  const rule = "─".repeat(cols)
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  const elapsed = busy ? Math.floor((Date.now() - startedAt.current) / 1000) : 0
  const queued = queue.length > 0 ? ` · ${queue.length} queued` : ""

  // <Static> prints each finished item once into the terminal's scrollback and never
  // repaints it, so streaming can't make history flicker; only the small footer
  // below redraws per frame.
  const history: HistoryItem[] = useMemo(() => [{ kind: "banner" }, ...blocks], [blocks])

  return (
    <>
      <Static items={history}>
        {(item) =>
          item.kind === "banner" ? <Banner key="banner" cols={cols} /> : <BlockView key={item.id} block={item} />
        }
      </Static>

      {live.thinking ? <Text dimColor>{live.thinking}</Text> : null}
      {live.text ? <Text>{live.text}</Text> : null}

      {/* Volatile state (spinner, timer, context) left; the model anchored right so it never jitters. */}
      <Box width={cols} justifyContent="space-between">
        <Text>
          {busy ? <Text color={ACCENT}>{frames[tick % frames.length]} working… </Text> : null}
          <Text dimColor>
            {contextStatus(state.context_tokens, state.context_size)}
            {busy ? ` · ${elapsed}s` : ""}
            {queued}
          </Text>
        </Text>
        <Text dimColor>
          {state.mode === "ask" ? "" : `${state.mode} · `}
          {state.model}
        </Text>
      </Box>
      {ask ? (
        <PermissionBox ask={ask} choice={choice} cols={cols} />
      ) : (
        <>
          <Text dimColor>{rule}</Text>
          <Text>
            {"› "}
            {input}
            <Text dimColor>▏</Text>
          </Text>
          <Text dimColor>{rule}</Text>
        </>
      )}
    </>
  )
}

const ANSWERS = ["allow", "always", "deny"] as const

const PREVIEW_DIFF_LINES = 8

// Shown in place of the input while a tool waits for permission: what the call will
// do, then the three answers with the highlighted one marked.
function PermissionBox({ ask, choice, cols }: { ask: PendingAsk; choice: number; cols: number }) {
  const command = typeof ask.input.command === "string" ? ask.input.command : undefined
  const path = typeof ask.input.path === "string" ? ask.input.path : undefined
  const title = command !== undefined ? "Bash command" : ask.tool === "edit" ? "Edit file" : ask.tool === "write" ? "Write file" : `Use ${ask.tool}`
  // Always-allow covers one exact bash command, but every call of any other tool.
  const scope = ask.tool === "bash" ? "this command" : `${ask.tool} calls`
  const labels = ["Yes", `Yes, and don't ask again for ${scope} this session`, "No (esc)"]
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} width={cols}>
      <Text bold>{title}</Text>
      <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
        {command !== undefined ? <Text>{command}</Text> : null}
        {command === undefined && path ? <Text>{path}</Text> : null}
        {ask.tool === "edit" ? <DiffPreview removed={ask.input.old_string} added={ask.input.new_string} /> : null}
        {ask.tool === "write" ? <DiffPreview added={ask.input.content} /> : null}
        {command === undefined && !path ? <Text dimColor>{JSON.stringify(ask.input)}</Text> : null}
      </Box>
      <Text>Do you want to proceed?</Text>
      {labels.map((label, index) =>
        index === choice ? (
          <Text key={label} color={ACCENT}>{`❯ ${index + 1}. ${label}`}</Text>
        ) : (
          <Text key={label}>{`  ${index + 1}. ${label}`}</Text>
        ),
      )}
    </Box>
  )
}

// The first lines of what an edit removes and adds, so the change is clear before it runs.
function DiffPreview({ removed, added }: { removed?: unknown; added?: unknown }) {
  const lines = (value: unknown) => (typeof value === "string" ? value.split("\n") : [])
  const removed_lines = lines(removed)
  const added_lines = lines(added)
  const hidden = Math.max(0, removed_lines.length - PREVIEW_DIFF_LINES) + Math.max(0, added_lines.length - PREVIEW_DIFF_LINES)
  return (
    <>
      {removed_lines.slice(0, PREVIEW_DIFF_LINES).map((line, index) => (
        <Text key={`-${index}`} color="red">{`- ${line}`}</Text>
      ))}
      {added_lines.slice(0, PREVIEW_DIFF_LINES).map((line, index) => (
        <Text key={`+${index}`} color="green">{`+ ${line}`}</Text>
      ))}
      {hidden > 0 ? <Text dimColor>{`… ${hidden} more lines`}</Text> : null}
    </>
  )
}

// ~49 columns wide; a narrower terminal gets a plain bold title instead.
const WORDMARK = [
  " █████╗ ██████╗  ██████╗ ██████╗ ██████╗ ███████╗",
  "██╔══██╗██╔══██╗██╔════╝██╔═══██╗██╔══██╗██╔════╝",
  "███████║██║  ██║██║     ██║   ██║██║  ██║█████╗  ",
  "██╔══██║██║  ██║██║     ██║   ██║██║  ██║██╔══╝  ",
  "██║  ██║██████╔╝╚██████╗╚██████╔╝██████╔╝███████╗",
  "╚═╝  ╚═╝╚═════╝  ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝",
]

// The welcome banner, printed once at the top of the scrollback.
function Banner({ cols }: { cols: number }) {
  if (cols < WORDMARK[0]!.length) {
    return (
      <Box marginBottom={1}>
        <Text color={ACCENT} bold>
          ADCODE
        </Text>
        <Text dimColor>{"  your terminal coding agent"}</Text>
      </Box>
    )
  }
  return (
    <Box flexDirection="column" marginBottom={1}>
      {WORDMARK.map((line, index) => (
        <Text key={index} color={ACCENT}>
          {line}
        </Text>
      ))}
      <Text dimColor>your terminal coding agent · type a task and press enter, ctrl-c interrupts</Text>
    </Box>
  )
}

const BlockView = memo(function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case "user":
      return <Text color={ACCENT}>{"› " + block.text}</Text>
    case "assistant":
      return <Text>{block.text}</Text>
    case "thinking":
      return <Text dimColor>{block.text}</Text>
    case "tool":
      return <Text dimColor>{`⏺ ${block.name}(${JSON.stringify(block.input)})`}</Text>
    case "result":
      return <Text dimColor>{"  ↳ "}{block.is_error ? <Text color="red">{block.text}</Text> : block.text}</Text>
    case "notice":
      return <Text dimColor>{"· " + block.text}</Text>
    case "error":
      return <Text color="red">{"✗ " + block.text}</Text>
    case "stat":
      return <Text dimColor>{`  ${formatDuration(block.duration_ms)} · ${formatTokens(block.tokens)} tokens`}</Text>
  }
})

// A stored conversation as transcript blocks: what was said and which tools ran.
function historyBlocks(messages: Message[]): NewBlock[] {
  return messages.flatMap((message): NewBlock[] => {
    if (message.role === "system") return []
    return message.content.flatMap((block): NewBlock[] => {
      if (block.type === "text" && block.text.trim()) return [{ kind: message.role === "user" ? "user" : "assistant", text: block.text.trim() }]
      if (block.type === "tool_use") return [{ kind: "tool", name: block.name, input: block.input }]
      if (block.type === "tool_result") return [{ kind: "result", text: preview(block.output), is_error: block.is_error }]
      return []
    })
  })
}

// The left status: how much of the model's window the conversation fills. Idle it
// reads as the window size alone (no lying "0%"); once in use it shows used tokens,
// the window, and a percent floored at 1 so any real usage looks alive.
function contextStatus(used: number, window: number | undefined): string {
  if (!window) return `${formatTokens(used)} tokens`
  if (used === 0) return `${Math.round(window / 1024)}K context`
  return `${formatTokens(used)} / ${Math.round(window / 1024)}K · ${Math.max(1, Math.round((used / window) * 100))}%`
}

// The first few lines of a tool's output, each clipped so one very long line can't
// blow up the transcript. Continuation lines indent under the "↳ " marker. The
// model receives the full output; this is only the on-screen preview.
const PREVIEW_LINES = 3
function preview(output: string): string {
  return output
    .split("\n")
    .slice(0, PREVIEW_LINES)
    .map((line) => (line.length > 100 ? `${line.slice(0, 100)}…` : line))
    .join("\n    ")
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : `${tokens}`
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}
