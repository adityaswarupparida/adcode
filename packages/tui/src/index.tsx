// The Ink renderer: a minimal, flat TUI that consumes the engine's event stream.
// It owns input and the permission prompt; the engine, loop, and tools are
// untouched — this is a renderer, not an engine.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { render, Box, Static, Text, useApp, useInput, useStdout } from "ink"
import {
  run,
  createPermissionEngine,
  replayContext,
  estimateTokens,
  renderSummary,
  type LoopDeps,
  type PermissionPolicy,
  type Tool,
  type Summary,
} from "@adcode/core"
import type { Message } from "@adcode/protocol"

export type RunTuiParams = {
  // Everything the loop needs except the permission engine, which the TUI supplies
  // so the prompt renders in-app instead of on a readline.
  deps: Omit<LoopDeps, "permission">
  policy: PermissionPolicy
  model: string
  session: { id?: string; messages: Message[]; summary: Summary | null }
}

// One finished line of the transcript. The live streaming text is separate.
type Block =
  | { id: number; kind: "user" | "assistant" | "notice" | "error"; text: string }
  | { id: number; kind: "tool"; name: string; input: unknown }
  | { id: number; kind: "result"; text: string; is_error: boolean }
  | { id: number; kind: "stat"; duration_ms: number; tokens: number }

type Pending = { tool: Tool; input: Record<string, unknown>; resolve: (answer: "allow" | "deny") => void }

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

function App(params: RunTuiParams) {
  const { exit } = useApp()
  const [blocks, setBlocks] = useState<Block[]>(seedBlocks(params.session.messages))
  const [live, setLive] = useState<{ text: string; thinking: string }>({ text: "", thinking: "" })
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [session, setSession] = useState(params.session)

  const nextId = useRef(blocks.length)
  const controller = useRef<AbortController | null>(null)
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

  const push = useCallback((block: NewBlock) => {
    setBlocks((prev) => [...prev, { ...block, id: nextId.current++ } as Block])
  }, [])

  // The permission asker: surface the request, then wait for the keypress answer.
  const asker = useCallback(
    (tool: Tool, toolInput: Record<string, unknown>) =>
      new Promise<"allow" | "deny">((resolve) => setPending({ tool, input: toolInput, resolve })),
    [],
  )
  const deps: LoopDeps = useMemo(
    () => ({ ...params.deps, permission: createPermissionEngine(params.policy, asker) }),
    [params.deps, params.policy, asker],
  )

  const runTurn = useCallback(
    async (text: string) => {
      let session_id = session.id
      if (!session_id) session_id = await params.deps.store.create_session({ title: text.slice(0, 60), cwd: params.deps.cwd })
      const user_message: Message = { role: "user", content: [{ type: "text", text }] }
      await params.deps.store.append_event(session_id, "message", user_message)
      push({ kind: "user", text })

      const signal = (controller.current = new AbortController()).signal
      setBusy(true)
      let acc = ""
      let thinking = ""
      const flushText = () => {
        if (acc.trim()) push({ kind: "assistant", text: acc.trim() })
        acc = ""
        thinking = ""
        setLive({ text: "", thinking: "" })
      }

      const generator = run({ session_id, messages: [...session.messages, user_message], summary: session.summary, deps, signal })
      for (let step = await generator.next(); !step.done; step = await generator.next()) {
        const event = step.value
        // Thinking arrives as per-token deltas: accumulate and show the whole chain
        // as it streams (Ink wraps it), so the start never scrolls out of view. It
        // clears once the answer text begins.
        if (event.type === "thinking") { thinking += event.text; setLive((l) => ({ ...l, thinking })) }
        else if (event.type === "text") { acc += event.text; thinking = ""; setLive((l) => ({ ...l, text: acc, thinking: "" })) }
        else if (event.type === "tool_use") { flushText(); push({ kind: "tool", name: event.name, input: event.input }) }
        else if (event.type === "tool_result") push({ kind: "result", text: preview(event.output), is_error: event.is_error })
        else if (event.type === "notice") { flushText(); push({ kind: "notice", text: event.text }) }
        else if (event.type === "error") { flushText(); push({ kind: "error", text: event.message }) }
        else if (event.type === "turn_end") { flushText(); push({ kind: "stat", duration_ms: event.duration_ms, tokens: event.tokens }) }
      }

      setLive({ text: "", thinking: "" })
      setBusy(false)
      controller.current = null
      const next = replayContext(await params.deps.store.read_events(session_id))
      setSession({ id: session_id, messages: next.messages, summary: next.summary })
    },
    [session, deps, params.deps, push],
  )

  useInput((ch, key) => {
    // Permission prompt: y allows, anything else denies.
    if (pending) {
      pending.resolve(ch.toLowerCase() === "y" ? "allow" : "deny")
      setPending(null)
      return
    }
    if (key.ctrl && ch === "c") {
      if (busy) controller.current?.abort()
      else exit()
      return
    }
    if (busy) return
    if (key.return) {
      const text = input.trim()
      setInput("")
      if (!text) return
      if (text === "/exit") return exit()
      if (text === "/clear") {
        setBlocks([])
        setSession({ id: undefined, messages: [], summary: null })
        return
      }
      void runTurn(text)
      return
    }
    if (key.backspace || key.delete) return setInput((s) => s.slice(0, -1))
    if (ch && !key.ctrl && !key.meta) setInput((s) => s + ch)
  })

  const used = estimateTokens(session.summary ? [renderSummary(session.summary), ...session.messages] : session.messages)
  const window = params.deps.provider.context_size
  const cols = stdout?.columns ?? 80
  const rule = "─".repeat(cols)
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  const elapsed = busy ? Math.floor((Date.now() - startedAt.current) / 1000) : 0

  // Finished output — the wordmark first, then every completed block — goes to
  // <Static>: Ink prints each item once into the terminal's own scrollback and
  // never repaints it, so streaming can't make the history flicker. Only the small
  // footer below (live text, status, composer) redraws per frame.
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
          <Text dimColor>{contextStatus(used, window)}{busy ? ` · ${elapsed}s` : ""}</Text>
        </Text>
        <Text dimColor>{params.model}</Text>
      </Box>
      <Text dimColor>{rule}</Text>
      {pending ? (
        <Text color="yellow">{`allow ${pending.tool.name}(${JSON.stringify(pending.input)})? [y/N] `}</Text>
      ) : (
        <Text>
          {"› "}
          {input}
          <Text dimColor>▏</Text>
        </Text>
      )}
      <Text dimColor>{rule}</Text>
    </>
  )
}

// Block-letter wordmark for the banner. ~49 columns wide; the Banner guards on
// that width.
const WORDMARK = [
  " █████╗ ██████╗  ██████╗ ██████╗ ██████╗ ███████╗",
  "██╔══██╗██╔══██╗██╔════╝██╔═══██╗██╔══██╗██╔════╝",
  "███████║██║  ██║██║     ██║   ██║██║  ██║█████╗  ",
  "██╔══██║██║  ██║██║     ██║   ██║██║  ██║██╔══╝  ",
  "██║  ██║██████╔╝╚██████╗╚██████╔╝██████╔╝███████╗",
  "╚═╝  ╚═╝╚═════╝  ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝",
]

// The welcome banner, printed once at the top of the scrollback. A narrow terminal
// falls back to a plain bold title instead of the wide wordmark.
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

function seedBlocks(messages: Message[]): Block[] {
  return messages.map((message, id) => {
    const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("")
    return { id, kind: message.role === "user" ? "user" : "assistant", text: message.role === "user" ? `› ${text}` : text }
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
