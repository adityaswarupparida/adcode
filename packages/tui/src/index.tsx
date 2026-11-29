// The Ink renderer. It sends commands to a session controller and renders the
// events it emits; the session itself lives in the controller.

import { isAbsolute, relative } from "node:path"
import { memo, useEffect, useMemo, useRef, useState } from "react"
import { render, Box, Static, Text, useApp, useInput, useStdout } from "ink"
import type { SessionController } from "@adcode/core"
import type { Message, SessionEvent, ToolDisplay } from "@adcode/protocol"
import { withoutSayTags, type Voice, type VoiceState } from "@adcode/voice"
import { markdownLines, type Span } from "./markdown"

// `resume` is a session to load once the TUI is listening, so its history shows.
// `show_thinking` starts with the model's reasoning visible; /thinking toggles it.
// `voice` is toggled by /voice, and `start_voice` turns it on at launch.
export type RunTuiParams = {
  controller: SessionController
  resume?: string
  show_thinking?: boolean
  voice?: Voice
  start_voice?: boolean
}

type Call = {
  id: string
  name: string
  input: Record<string, unknown>
  result?: { output: string; is_error: boolean; display?: ToolDisplay }
}

// One finished line of the transcript. The live streaming text is separate. A
// "step" is the tool calls of one model response, shown as a single line; a
// "step_detail" is the same calls printed in full on ctrl+o.
type Block =
  | { id: number; kind: "user" | "assistant" | "thinking" | "notice" | "error"; text: string }
  | { id: number; kind: "step" | "step_detail"; calls: Call[] }
  // `tokens` is what the model generated during the turn.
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

export function App({ controller, resume, show_thinking = false, voice, start_voice = false }: RunTuiParams) {
  const { exit } = useApp()
  const [blocks, setBlocks] = useState<Block[]>([])
  const [live, setLive] = useState<{ text: string; thinking: string }>({ text: "", thinking: "" })
  // The step in progress, and the last finished one, which ctrl+o expands.
  const [liveStep, setLiveStep] = useState<Call[]>([])
  const lastStep = useRef<Call[]>([])
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(controller.state().running)
  const [pending, setPending] = useState<PendingAsk[]>([])
  const [queue, setQueue] = useState<string[]>([])
  // Bumped on events that change controller state (model, mode, context), so the footer re-reads it.
  const [, setRevision] = useState(0)

  const nextId = useRef(0)
  // Only touches the state setter and a ref, so it is safe to call from subscriptions made once.
  const push = (...items: NewBlock[]) =>
    setBlocks((prev) => [...prev, ...items.map((item) => ({ ...item, id: nextId.current++ }) as Block)])
  // A failed start has already reported what is missing through the voice's error event.
  const startVoice = async (target: Voice) => {
    if (!(await target.start())) return
    const interrupt = target.interruptible() ? "talk over Ade or press esc to interrupt" : "esc stops a reply"
    push({ kind: "notice", text: `voice on — speak and Ade answers aloud · ${interrupt} · /voice turns it off` })
  }
  // Read by the event handler, which subscribes once and so can't see state updates.
  const [showThinking, setShowThinking] = useState(show_thinking)
  const showThinkingRef = useRef(show_thinking)
  showThinkingRef.current = showThinking
  const { stdout } = useStdout()

  // Spinner + elapsed timer for the activity line, ticking only while a turn runs.
  // The clock restarts with each message, so a queued one gets its own count.
  const [tick, setTick] = useState(0)
  const startedAt = useRef(0)
  useEffect(() => {
    if (!busy) return
    setTick(0)
    const id = setInterval(() => setTick((t) => t + 1), 100)
    return () => clearInterval(id)
  }, [busy])
  // Tokens the model has generated this turn: the counts it reported for finished
  // responses, plus an estimate (~4 characters a token) for the one still streaming.
  const reportedTokens = useRef(0)
  const streamingChars = useRef(0)
  const turnTokens = () => reportedTokens.current + Math.round(streamingChars.current / 4)

  useEffect(() => {
    // Streaming reasoning and text accumulate here and become blocks once something
    // else starts; reasoning is kept only while it is shown.
    let text = ""
    let thinking = ""
    const flushThinking = () => {
      if (thinking.trim() && showThinkingRef.current) push({ kind: "thinking", text: thinking.trim() })
      thinking = ""
    }
    const flushText = () => {
      flushThinking()
      if (text.trim()) push({ kind: "assistant", text: text.trim() })
      text = ""
      setLive({ text: "", thinking: "" })
    }
    // A step ends when the model's next response starts, or anything else is printed.
    let step: Call[] = []
    const flushStep = () => {
      if (step.length > 0) {
        push({ kind: "step", calls: step })
        lastStep.current = step
      }
      step = []
      setLiveStep([])
    }
    const flushAll = () => {
      flushText()
      flushStep()
    }

    const onEvent = (event: SessionEvent) => {
      switch (event.type) {
        // Thinking arrives as per-token deltas. It always accumulates, so /thinking
        // can reveal a chain mid-stream; hidden, it only turns the spinner to "thinking".
        case "thinking":
          streamingChars.current += event.text.length
          thinking += event.text
          return setLive((current) => ({ ...current, thinking }))
        case "text":
          streamingChars.current += event.text.length
          flushThinking()
          flushStep()
          text += event.text
          return setLive({ text, thinking: "" })
        case "turn_start":
          return flushStep()
        case "user":
          startedAt.current = Date.now()
          reportedTokens.current = 0
          streamingChars.current = 0
          return push({ kind: "user", text: event.text })
        // The real count replaces the estimate for the response that just finished.
        case "usage":
          reportedTokens.current += event.usage.output_tokens
          streamingChars.current = 0
          return
        case "tool_use":
          flushText()
          step = [...step, { id: event.id, name: event.name, input: event.input }]
          return setLiveStep(step)
        case "tool_result": {
          const result = { output: event.output, is_error: event.is_error, display: event.display }
          step = step.map((call) => (call.id === event.tool_use_id ? { ...call, result } : call))
          return setLiveStep(step)
        }
        case "notice":
          flushAll()
          return push({ kind: "notice", text: event.text })
        case "error":
          flushAll()
          return push({ kind: "error", text: event.message })
        case "turn_end":
          flushAll()
          if (event.reason === "aborted") push({ kind: "notice", text: "interrupted" })
          return push({ kind: "stat", duration_ms: event.duration_ms, tokens: turnTokens() })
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
          flushAll()
          setBusy(event.running)
          return setRevision((revision) => revision + 1)
        // <Static> can't erase what it printed, so a loaded session is appended
        // under a divider rather than replacing the screen.
        case "session":
          flushAll()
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

  const [voiceState, setVoiceState] = useState<VoiceState>("off")
  const [caption, setCaption] = useState("")
  useEffect(() => {
    if (!voice) return
    const unsubscribe = voice.subscribe((event) => {
      if (event.type === "state") return setVoiceState(event.state)
      if (event.type === "caption") return setCaption(event.text)
      push({ kind: "error", text: event.message })
    })
    if (start_voice) void startVoice(voice)
    // The microphone is a child process; left running, it would keep adcode alive after exit.
    return () => {
      unsubscribe()
      voice.stop()
    }
  }, [voice, start_voice])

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
    // A reply being read aloud is the first thing ctrl+c or esc stops.
    if ((key.ctrl && ch === "c") || key.escape) {
      if (voice?.hush()) return
      if (key.escape) return
      if (busy) controller.interrupt()
      else exit()
      return
    }
    // <Static> can't reopen a printed line, so expanding prints the step in full below.
    if (key.ctrl && ch === "o") {
      const calls = liveStep.length > 0 ? liveStep : lastStep.current
      if (calls.length > 0) push({ kind: "step_detail", calls })
      return
    }
    if (key.return) {
      const text = input.trim()
      setInput("")
      if (!text) return
      if (text === "/exit") return exit()
      if (text === "/clear") return controller.clear()
      if (text === "/voice") {
        if (!voice) return push({ kind: "notice", text: "voice isn't available here" })
        if (voice.state() === "off") return void startVoice(voice)
        voice.stop()
        return push({ kind: "notice", text: "voice off" })
      }
      if (text === "/thinking") {
        setShowThinking(!showThinking)
        return push({ kind: "notice", text: showThinking ? "reasoning hidden" : "reasoning shown" })
      }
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
  const elapsed = busy ? Date.now() - startedAt.current : 0
  const queued = queue.length > 0 ? ` · ${queue.length} queued` : ""

  // <Static> prints each finished item once into the terminal's scrollback and never
  // repaints it, so streaming can't make history flicker; only the small footer
  // below redraws per frame.
  const history: HistoryItem[] = useMemo(() => [{ kind: "banner" }, ...blocks], [blocks])

  return (
    <>
      <Static items={history}>
        {(item) =>
          item.kind === "banner" ? <Banner key="banner" cols={cols} /> : <BlockView key={item.id} block={item} cwd={state.cwd} cols={cols} />
        }
      </Static>

      {live.thinking && showThinking ? <Text dimColor>{live.thinking}</Text> : null}
      {live.text ? <Markdown text={live.text} width={cols} /> : null}
      {liveStep.length > 0 ? <StepLine calls={liveStep} cwd={state.cwd} /> : null}

      {/* Activity on the left, session state on the right, so the state never moves as activity comes and goes. */}
      <Box width={cols} justifyContent="space-between">
        <Text>
          <VoiceIndicator state={voiceState} interruptible={voice?.interruptible() ?? false} />
          {busy ? <Text color={ACCENT}>{`${frames[tick % frames.length]} ${live.thinking ? "thinking" : "working"}… `}</Text> : null}
          {busy ? <Text dimColor>{`(${formatDuration(elapsed)} · ↓ ${formatTokens(turnTokens())} tokens · ctrl+c to stop)${queued}`}</Text> : null}
        </Text>
        <Text dimColor>
          {[state.mode === "ask" ? "" : state.mode, contextStatus(state.context_tokens, state.context_size), state.model]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </Box>
      {ask ? (
        <PermissionBox ask={ask} choice={choice} cols={cols} voiceOn={voiceState !== "off" && voiceState !== "starting"} />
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
      {caption ? <Caption text={caption} cols={cols} /> : null}
    </>
  )
}

// What Ade is saying, on one line that keeps the latest words in view as they're spoken.
function Caption({ text, cols }: { text: string; cols: number }) {
  return (
    <Box width={cols}>
      <Box flexShrink={0}>
        <Text color={ACCENT}>{"♪ "}</Text>
      </Box>
      <Text wrap="truncate-start">{text}</Text>
    </Box>
  )
}

const ANSWERS = ["allow", "always", "deny"] as const

// Leads the footer while voice is on, so it's clear whether the microphone is live.
function VoiceIndicator({ state, interruptible }: { state: VoiceState; interruptible: boolean }) {
  switch (state) {
    case "off":
      return null
    case "starting":
      return <Text dimColor>{"◌ starting voice…  "}</Text>
    case "listening":
      return <Text dimColor>{"● listening  "}</Text>
    case "hearing":
      return <Text color={ACCENT}>{"● hearing you  "}</Text>
    case "transcribing":
      return <Text color={ACCENT}>{"◌ transcribing…  "}</Text>
    case "speaking":
      return <Text color={ACCENT}>{interruptible ? "♪ speaking · talk or esc to interrupt  " : "♪ speaking · esc to stop  "}</Text>
  }
}

const PREVIEW_DIFF_LINES = 8

// Shown in place of the input while a tool waits for permission: what the call will
// do, then the three answers with the highlighted one marked.
function PermissionBox({ ask, choice, cols, voiceOn }: { ask: PendingAsk; choice: number; cols: number; voiceOn: boolean }) {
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
      {voiceOn ? <Text dimColor>{"or say yes, always or no"}</Text> : null}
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

const BlockView = memo(function BlockView({ block, cwd, cols }: { block: Block; cwd: string; cols: number }) {
  switch (block.kind) {
    case "user":
      return <Text color={ACCENT}>{"› " + block.text}</Text>
    case "assistant":
      return <Markdown text={block.text} width={cols} />
    case "thinking":
      return <Text dimColor>{block.text}</Text>
    case "step":
      return <StepLine calls={block.calls} cwd={cwd} />
    case "step_detail":
      return <StepDetail calls={block.calls} cwd={cwd} />
    case "notice":
      return <Text dimColor>{"· " + block.text}</Text>
    case "error":
      return <Text color="red">{"✗ " + block.text}</Text>
    case "stat":
      return <Text dimColor>{`  ${formatDuration(block.duration_ms)} · ↓ ${formatTokens(block.tokens)} tokens`}</Text>
  }
})

// The prefix sits in its own column so wrapped text keeps the list or quote indent.
function Markdown({ text, width }: { text: string; width: number }) {
  const lines = useMemo(() => markdownLines(withoutSayTags(text), width), [text, width])
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        <Box key={index}>
          {line.prefix.length > 0 ? (
            <Box flexShrink={0}>
              <Text>{line.prefix.map(spanView)}</Text>
            </Box>
          ) : null}
          <Text>{line.spans.length > 0 ? line.spans.map(spanView) : " "}</Text>
        </Box>
      ))}
    </Box>
  )
}

// Inline code takes a named colour, so it follows the user's terminal theme.
function spanView(span: Span, index: number) {
  return (
    <Text
      key={index}
      bold={span.bold}
      italic={span.italic}
      strikethrough={span.strike}
      underline={span.underline}
      dimColor={span.dim}
      color={span.code ? "cyan" : undefined}
    >
      {span.text}
    </Text>
  )
}

// Shows only the latest call, with a count of the others and any failures.
function StepLine({ calls, cwd }: { calls: Call[]; cwd: string }) {
  const latest = calls.at(-1)
  if (!latest) return null
  const others = calls.length - 1
  const failed = calls.filter((call) => call.result?.is_error).length
  const diff = latest.result?.display?.kind === "diff" ? ` +${latest.result.display.added} -${latest.result.display.removed}` : ""
  return (
    <Text dimColor>
      {`  ↳ ${callLabel(latest, cwd)}${diff}${others > 0 ? `  +${others} more` : ""} · ctrl+o to expand`}
      {failed > 0 ? <Text color="red">{` · ${failed} failed`}</Text> : null}
    </Text>
  )
}

// Results are summarized (counts, diffs, the todo list) rather than printed raw.
function StepDetail({ calls, cwd }: { calls: Call[]; cwd: string }) {
  return (
    <Box flexDirection="column">
      {calls.map((call) => (
        <Box key={call.id} flexDirection="column">
          <Text dimColor>{`⏺ ${callLabel(call, cwd)}`}</Text>
          {call.result ? <ResultDetail result={call.result} /> : null}
        </Box>
      ))}
    </Box>
  )
}

const MAX_DETAIL_DIFF_LINES = 20
const TODO_MARKER = { pending: "☐", in_progress: "◐", done: "☒" } as const

function ResultDetail({ result }: { result: NonNullable<Call["result"]> }) {
  const display = result.display
  if (result.is_error) return <Text color="red">{`  ↳ ${preview(result.output)}`}</Text>
  if (display?.kind === "diff") {
    const lines = display.hunks.flatMap((hunk) => hunk.lines)
    return (
      <Box flexDirection="column">
        <Text dimColor>{`  ↳ Updated ${display.path} with ${plural(display.added, "addition")} and ${plural(display.removed, "removal")}`}</Text>
        {lines.slice(0, MAX_DETAIL_DIFF_LINES).map((line, index) => (
          <Text key={index} color={line.startsWith("+") ? "green" : line.startsWith("-") ? "red" : undefined} dimColor={line.startsWith(" ")}>
            {`      ${line}`}
          </Text>
        ))}
        {lines.length > MAX_DETAIL_DIFF_LINES ? <Text dimColor>{`      … ${lines.length - MAX_DETAIL_DIFF_LINES} more lines`}</Text> : null}
      </Box>
    )
  }
  if (display?.kind === "todo") {
    return (
      <Box flexDirection="column">
        {display.items.map((item, index) => (
          <Text key={index} dimColor={item.status === "done"}>{`  ${index === 0 ? "↳" : " "} ${TODO_MARKER[item.status]} ${item.content}`}</Text>
        ))}
      </Box>
    )
  }
  return <Text dimColor>{`  ↳ ${resultSummary(result)}`}</Text>
}

function resultSummary(result: NonNullable<Call["result"]>): string {
  const display = result.display
  if (display?.kind === "read") {
    if (display.lines === 0) return "Read an empty file"
    if (display.lines === display.total) return `Read ${plural(display.lines, "line")}`
    return `Read lines ${display.from}–${display.from + display.lines - 1} of ${display.total}`
  }
  if (display?.kind === "found") {
    return `Found ${plural(display.count, display.unit === "match" ? "match" : "file")}${display.capped ? " (stopped at the limit)" : ""}`
  }
  if (display?.kind === "diff") return `${display.path} +${display.added} -${display.removed}`
  if (display?.kind === "todo") return plural(display.items.length, "item")
  return preview(result.output)
}

function plural(count: number, noun: string): string {
  if (count === 1) return `1 ${noun}`
  return `${count} ${noun.endsWith("ch") ? `${noun}es` : `${noun}s`}`
}

const MAX_LABEL_CHARS = 80

// A call as its tool and main argument, e.g. Read(src/loop.ts) or Bash(bun test).
function callLabel(call: Call, cwd: string): string {
  const argument = (key: string) => {
    const value = call.input[key]
    return typeof value === "string" ? value : ""
  }
  const title = call.name.charAt(0).toUpperCase() + call.name.slice(1)
  if (call.name === "read" || call.name === "write" || call.name === "edit") return `${title}(${shortPath(argument("path"), cwd)})`
  if (call.name === "bash") return `${title}(${clip(argument("command"))})`
  if (call.name === "grep" || call.name === "glob") return `${title}(${clip(JSON.stringify(argument("pattern")))})`
  if (call.name === "todo") return `${title}(${Array.isArray(call.input.items) ? call.input.items.length : 0} items)`
  return `${call.name}(${clip(JSON.stringify(call.input))})`
}

// Paths inside the working directory are shown relative to it.
function shortPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path
  const inside = relative(cwd, path)
  return inside.startsWith("..") ? path : inside
}

function clip(text: string): string {
  const line = text.split("\n")[0] ?? ""
  return line.length > MAX_LABEL_CHARS || text.includes("\n") ? `${line.slice(0, MAX_LABEL_CHARS)}…` : line
}

// A stored conversation as transcript blocks, each response's tool calls as one step.
function historyBlocks(messages: Message[]): NewBlock[] {
  const results = new Map(
    messages.flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === "tool_result" ? [[block.tool_use_id, { output: block.output, is_error: block.is_error }] as const] : [],
      ),
    ),
  )
  return messages.flatMap((message): NewBlock[] => {
    if (message.role === "system") return []
    const said = message.content.flatMap((block): NewBlock[] =>
      block.type === "text" && block.text.trim() ? [{ kind: message.role === "user" ? "user" : "assistant", text: block.text.trim() }] : [],
    )
    const calls = message.content.flatMap((block): Call[] =>
      block.type === "tool_use" ? [{ id: block.id, name: block.name, input: block.input, result: results.get(block.id) }] : [],
    )
    return calls.length > 0 ? [...said, { kind: "step", calls }] : said
  })
}

// How much of the model's window the conversation fills. Before any use it reads as
// the window size alone (no lying "0%"); after, a percent floored at 1 so any real
// usage looks alive.
function contextStatus(used: number, window: number | undefined): string {
  if (!window) return `${formatTokens(used)} tokens`
  if (used === 0) return `${Math.round(window / 1024)}K context`
  return `${Math.max(1, Math.round((used / window) * 100))}% context used`
}

// The first few lines of a tool's output, each clipped so one very long line can't
// blow up the transcript. Continuation lines indent under the "↳ " marker. The
// model receives the full output; this is only the on-screen preview.
const PREVIEW_LINES = 3
function preview(output: string): string {
  return output
    .trimEnd()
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
