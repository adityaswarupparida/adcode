# adcode — Engineering TODOs

Quality-infrastructure and codebase-health tasks, separate from product work in `ROADMAP.md`.
These make the codebase easier to extend and harder to break. Pick them off one by one.

**Status:** ⬜ todo · 🔜 next · ✅ done

---

## Done

- [x] Monorepo skeleton — Bun workspaces: `@adcode/protocol`, `@adcode/core`, `@adcode/cli`
- [x] Cross-package `@adcode/*` imports (the professional package aliases)
- [x] Revert the leftover phase-style header in `message.ts`
- [x] `tsconfig`: `noUnusedLocals`, `noUnusedParameters` (enforce "no sloppy code" at compile time)

## Pending

- [ ] Retrofit all file comments to `CONVENTIONS.md` (JSDoc on the contract surface; minimal inline)
- [ ] Optional intra-package `@/` alias — deferred; relative imports are fine while packages are small

## Quality gate

- [ ] Formatter (Biome) — one style, no debate
- [ ] Linter — catch unused, unhandled promises, stray `console.log`, `any`
- [ ] `bun check` script — run format + lint + typecheck + test together
- [ ] Pre-commit hook running the gate
- [ ] CI running the gate on every push

## Structure & safety

- [ ] Enforce dependency direction — core (loop, types) never imports a concrete provider/tool/store
      (lint rule or `madge` for import cycles)
- [ ] Consistent error strategy — typed errors in one place, actionable messages
- [ ] Centralize constants (`TIMEOUT_MS`, `MAX_OUTPUT_CHARS`, `DEFAULT_MAX_TURNS`, defaults)

## Docs for extenders

- [ ] "How to add a provider" guide (by example)
- [ ] "How to add a tool" guide (by example)
- [ ] README — install, run, test, and the mental model in five sentences

## Later

- [ ] Structured logging with session/turn correlation ids
- [ ] CHANGELOG + semantic versioning (once others depend on it)
