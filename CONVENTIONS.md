# adcode — Code Conventions

How we write and document code so that anyone can read a file cold, understand it, and extend it
without needing to know our internal plans. The guiding rule: **code is self-contained and
timeless.** A comment explains the code on its own terms — never in terms of our roadmap, phases, or
schedule. Project tracking lives in `ROADMAP.md`; the code documents itself.

This file covers **documentation, comments, imports, and structure** — the rules that apply across
the whole codebase. Per-language style lives in the references below.

### Language conventions

**TypeScript** (the engine and TS surfaces):
- Project style guide: `.claude/skills/typescript/SKILL.md` — Bun APIs, early returns over `else`,
  `const` over `let`, type inference, no star/aliased imports, snake_case for stored fields.
- Tooling: `tsc --noEmit` (strict) and `bun test` gate every change.

**Go** (the future control plane):
- Project style guide: `.claude/skills/go/SKILL.md` — idiomatic Go (package design, errors,
  interfaces, concurrency, testing, project layout).
- Baselines it builds on: 
  [Effective Go](https://go.dev/doc/effective_go),
  [Go Code Review Comments](https://go.dev/wiki/CodeReviewComments),
  [Google Go Style Guide](https://google.github.io/styleguide/go/).
- Tooling: `gofmt` (non-negotiable), `go vet`, `golangci-lint`.

The cross-cutting rules in this file (self-contained comments, no future narrative, no sloppy code)
apply to both languages; the per-language references settle formatting and idiom.

---

## 1. Principles

1. **No internal project vocabulary in code.** No phase numbers, sprint names, or ticket references
   in comments. Those date the code to a plan that will change; a reader two years from now should
   not need that context.
2. **Explain *why*, not *what*.** Comment a non-obvious constraint, a contract, or a surprising
   decision. Never narrate code that already reads clearly.
3. **No future narrative.** No "later we'll…", "eventually…", "for now…". Describe what the code
   *is* and does today.
4. **State limitations as facts.** If an implementation is deliberately simple, say what it does and
   what it therefore doesn't ("drops the oldest message rather than summarizing it") — an honest
   description of present behavior, not a promise about the future.
5. **Document the contract, especially the extension surface.** The types someone implements to
   extend the system get a real doc comment explaining how to implement them correctly.
6. **Present tense, plain words**, written for someone new to the file.
7. **Keep it minimal.** One idea per comment, one line where it fits. Say only what the code can't
   say for itself. If a comment needs a paragraph, the code probably needs a smaller function.
8. **Don't repeat what's already said.** If a nearby doc comment or the code itself already states
   it, don't restate it — unless the reader needs it at that spot (a safety flag at the risky line,
   a keep-in-sync note at both ends).

## 2. Doc comments (`/** */`) — the public surface

Use JSDoc on **exported types and functions that form the system's contract** — what another
engineer reads to use or extend a module. Keep it short: what it's for, and only the constraints a
caller would otherwise miss.

```ts
/**
 * A capability the model can invoke.
 *
 * `read_only` lets the permission layer skip the prompt; `concurrency_safe` lets
 * the scheduler run it in parallel. Both default to false when unsure. `run` may
 * throw — the caller turns that into an error result.
 */
export type Tool = { ... }
```

Do **not** JSDoc trivial exports (a plain type alias, an obvious helper) — a comment that restates
the name is noise.

## 3. Inline comments (`//`) — the internal how

Inside a function, comment only for the reasons in §1: a non-obvious *why*, a contract that must
hold, or a security guard. Place the comment above the line or block it describes, never trailing.

```ts
// Every tool call produces exactly one result regardless of deny / throw /
// abort, so the request that follows always has matching pairs.
```

Two optional emphasis markers, used sparingly and only when a reader would otherwise miss the point:

- `SAFETY:` — a security or correctness guard; say what it prevents.
- `INVARIANT:` — a rule that must always hold; breaking it is a bug.

Reach for plain prose first; use a marker only when the flag genuinely helps.

## 4. Imports

- Path alias `@/` maps to `src/` — import from the root (`@/tool`), not with `../../` chains.
- Never rename bindings (`import { foo as bar }`) and never star-import (`import * as x`). Path
  aliases are not binding renames — they are allowed and preferred.
- `import type` for type-only imports.

## 5. Structure

- **Happy path first**, supporting helpers below the main export.
- Helpers named for a real concept (`replayMessages`), never `helper2`.
- Keep a helper next to the code it supports.

## 6. No sloppy code

Non-negotiable, enforced by tooling where possible:

- No `any`, no unused imports or variables, no dead code.
- No unhandled promises; no `console.log` left in shipping paths.
- Name things fully — no `x`, `tmp`, `data2`. A reader should not have to guess.
- One responsibility per function; if it needs a paragraph of comment, split it.
- `tsc --noEmit` clean and `bun test` green before any change is considered done.

## 7. Tests

- One test per behavior or invariant; the test name states the claim
  (`"interrupt mid-tool still pairs the tool_use and replays valid"`).
- Assert against observable output (a returned result, the replayed store), not internal state.

## 8. Branch names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type
prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `path-confinement`.

## 9. Commits and PR titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional; use the
affected package or area when helpful, e.g. `protocol`, `core`, `cli`, or `docs`.

Examples: `fix(cli): interrupt keeps the session`, `docs: add contributing guide`,
`chore(core): centralize constants`.

Keep the message to the change itself. Never add tool or co-author trailers — no
`Co-Authored-By:`, no `Claude-Session:`, no "Generated with" lines. The history records
what changed, not what wrote it.

---

## 10. Glossary

Core terms, used consistently in code and comments:

- **turn** — one pass of the loop: stream from the model, run any tools, feed results back.
- **tool_use / tool_result** — a model's request to call a tool, and the paired outcome. They always
  come in pairs; keeping them paired is the loop's central guarantee.
- **event** — a typed message the engine emits; a renderer consumes these.
- **provider** — an adapter to a model backend.
- **session** — one conversation, stored as an append-only log of events.
- **replay** — rebuilding a session's state by reading its events back in order.
