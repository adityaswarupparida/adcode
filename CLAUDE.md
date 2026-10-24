# adcode — working notes for Claude Code

A terminal coding agent built from scratch: a Bun/TypeScript monorepo that runs on
local models (Ollama) behind a provider abstraction. See `README.md` for the pitch.

## Layout

Bun workspaces under `packages/`, dependencies flow one way:

- `@adcode/protocol` — the wire contract (`Message`, content blocks, `EngineEvent`). Depends on nothing.
- `@adcode/core` — the engine: agent loop, providers, tools, session store, permission engine, context
  management. Depends on protocol.
- `@adcode/cli` — the terminal front end: a REPL that consumes the engine's event stream.

Ports and adapters: `core` owns the interfaces (`ModelProvider`, `Tool`, `SessionStore`,
`PermissionEngine`); adapters implement them. The loop is an async generator emitting typed events; it
knows nothing about the terminal, the database, or the model backend.

## Commands

- `bun test` — the test suite (gate for every change).
- `bun run typecheck` (`tsc --noEmit`, strict) — the other gate.
- `bun start` — run the CLI against the local model.

## Conventions

`CONVENTIONS.md` is the source of truth for documentation, comments, imports, and structure; the
language skills (`.claude/skills/typescript`, `.claude/skills/go`) settle style. Code is
**self-contained and timeless** — it reads clearly to someone new to the file, names things in full
(no cryptic abbreviations), and never refers to our roadmap or phases.

**Comments: 1–3 lines, and only when the why is non-obvious** — an invariant, a gotcha, or a
tradeoff. Delete any comment that just restates the code, but keep one that reveals what the name
hides — units, limits, side effects, no-op cases.

**Always re-read `CONVENTIONS.md` and check the changed code against it after a development or build task
is done, before handing off.** A green build is not the bar; readable, convention-following code is.
