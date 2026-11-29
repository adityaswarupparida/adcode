# adcode

A coding agent for the terminal, driven by local, open models. No API key, no cloud — the model
runs on your machine.

## Requirements

- [Bun](https://bun.sh) ≥ 1.3
- [Ollama](https://ollama.com) with a tool-capable model pulled (e.g. `ollama pull qwen2.5`),
  only needed to run the agent live — the tests don't need it.

## Quick start

```sh
bun install         # link the workspace packages
bun test            # run the engine test suite
bun start           # start the terminal agent (needs Ollama running)
```

Pick a model with `ADCODE_MODEL` (defaults to `qwen2.5`):

```sh
ADCODE_MODEL=qwen2.5 bun start
```

In the prompt, type a request; the agent streams its reply and asks before running any command
(`y` once, `a` always for this session). A message typed mid-turn queues. Ctrl-C interrupts the
current turn without quitting. `/exit` quits.

```sh
bun start --resume                          # continue the last session in this directory
bun start --mode accept_edits               # let file edits through without asking
bun start --thinking                        # show the model's reasoning (or toggle with /thinking)
bun start -p "explain src/loop.ts"          # run one prompt headless and print the answer
bun start -p "fix the test" --mode full_access --json   # every event as a line of JSON
bun start -p "refactor x" --max-turns 30    # cap model round trips (-p defaults to 100; interactive has none)
bun start --voice                           # talk to the agent and hear its replies (or toggle with /voice)
```

### Voice

Voice mode listens to the microphone and sends each spoken phrase as a message, with a quick "Okay"
the moment it's understood. Ade talks to you the way a colleague would: it writes what it says aloud
apart from what it shows, so you hear a spoken answer and short notes as it works, while code, lists
and details stay on screen. A caption under the input shows the words as they're spoken. When a tool
needs permission, Ade asks what it's for ("Can I run bun test?"), and you can answer by saying yes,
always or no. A question asked while Ade works waits its turn rather than cutting off the reply
before it, and Ade never starts talking while you're mid-phrase. It runs entirely on your machine:

```sh
brew install whisper-cpp                    # speech to text
curl -L --create-dirs -o ~/.adcode/voice/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin
```

Recording uses `ffmpeg` or sox's `rec`, and playback `ffmpeg` (macOS), `paplay`, `aplay` or sox's
`play`. Replies are spoken by [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) (Apache 2.0),
which runs on the CPU in its own process and downloads its model (about 330 MB) into
`~/.adcode/voice/kokoro` the first time voice starts; if it can't load, macOS's `say` speaks instead.

On speakers the microphone is off while Ade talks, so it never hears itself, and Esc cuts a reply
short. On headphones the microphone stays on, so you can talk over Ade: it stops at once, then
carries on after "go on", drops the rest after "stop", or answers what you said instead.

`ADCODE_KOKORO_VOICE` picks another voice than `af_bella` (e.g. `af_heart`, `am_michael`,
`bf_emma`), `ADCODE_VOICE_HEADPHONES=1` or `0` overrides the headphone check, and
`ADCODE_WHISPER_MODEL` points at a different Whisper model (a non-`.en` one understands other
languages).

## Layout

A Bun-workspaces monorepo, split by boundary:

```
packages/
  protocol/   the wire contract — serializable types only (Message, EngineEvent)
  core/       the headless engine — loop, providers, tools, permission, store, session controller
  tui/        the Ink terminal UI
  voice/      hands-free use — microphone to message, reply to speech, as a session controller client
  cli/        the entry point — wires the engine and picks a front end (TUI, line REPL, or -p)
```

Dependency direction: `protocol` depends on nothing; `core` depends on `protocol`; `tui` and `cli`
depend on both. New surfaces (web, desktop, mobile) and a Go control plane attach to `protocol` without
touching the engine.

## How it works

The engine is a single async loop that **emits typed events** — a renderer consumes them, knowing
nothing about the model, tools, or storage. A **provider** adapts a model backend (Ollama, any
OpenAI-compatible API, or Anthropic's Messages API) to a normalized event stream. **Tools** are capabilities the model can call; every call passes through
a **permission** gate first. A **session** is an append-only log of events, so state is rebuilt by
replaying it.

A **session controller** wraps the loop for clients: it takes commands (send, interrupt, answer a
permission ask, switch model or mode, resume, revert a turn) and emits plain-JSON events, so the
TUI, the line REPL, and a headless run all drive the same session the same way. In a git repo it
snapshots the working tree around each turn, so every turn has a diff and can be reverted.

Extending is adding an adapter behind an existing interface: a new provider (`ModelProvider`), a new
tool (`Tool`), or a new store (`SessionStore`). The loop does not change.

## Development

```sh
bun test            # tests
bun run typecheck   # type-check (strict)
```

Both must pass before a change is done.

## Docs

- `CONVENTIONS.md` — how we write and document code
- `TODOS.md` — engineering tasks
- `reference/internal/` — architecture, decisions, roadmap, and the robustness checklist
- `reference/` — study notes on the systems that informed this design
