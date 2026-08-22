---
name: typescript
description: >
  TypeScript style guide for adcode — general principles, imports, error handling, async, type
  modeling, testing, and type checking. Use whenever TypeScript is written, reviewed, debugged, or
  refactored — any .ts/.tsx file, package.json, or tsconfig, and whenever the user mentions
  TypeScript, even if they don't ask for "idiomatic" code.
---

# Idiomatic TypeScript

Practical TypeScript conventions for building adcode — clear, minimal, and strongly typed.

## When to Activate

- Writing new TypeScript
- Reviewing, auditing, or refactoring existing TypeScript
- Designing packages, modules, or public types
- Any question about imports, error handling, async, or type modeling

## Style Guide

Language style for adcode. Comments, structure, git conventions, and the glossary live in
`CONVENTIONS.md`.

### General Principles

- Keep things in one function unless composable or reusable
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Avoid `try`/`catch` where possible
- Avoid the `any` type; use `unknown` and narrow, or a generic
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- Prefer string-literal unions or `const` objects over TS `enum`
- Prefer `??` and optional chaining over `||` for nullish values
- camelCase for values and functions, PascalCase for types
- Prefer `undefined` over `null` for absence
- Avoid non-null assertions (`!`); narrow, guard, or default instead
- Mark data that should not be mutated `readonly`, and literals `as const`
- Treat `as` as a last resort; validate untrusted input (provider responses, config, tool inputs) at the boundary with zod
- Use `satisfies` to check a value against a type without widening it

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use star imports. Do not use `import * as Foo from "..."` or `import type * as Foo from "..."`.
- Use `import type` for type-only imports.
- Prefer named exports over default exports.
- If a namespace-style value is needed, import the module's own exported namespace by name, for example `import { Session } from "@adcode/core"`, then reference `Session.id`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Avoid inline chains such as `await import("./module").then((mod) => mod.value())` or `(await import("./module")).value()`. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Discriminated Unions

Switch on the discriminant and end with an exhaustiveness check, so adding a variant fails to compile
everywhere it must be handled.

```ts
function assertNever(value: never): never {
  throw new Error(`unhandled: ${JSON.stringify(value)}`)
}

switch (event.type) {
  case "text":
    return renderText(event)
  case "tool_use":
    return renderToolUse(event)
  default:
    return assertNever(event)
}
```

### Error Handling

- Avoid `try`/`catch`. Return typed errors or result values instead of throwing across normal
  control flow.
- The exception is a boundary that touches the outside world (a subprocess, a network call): catch
  there and turn the failure into a value the caller can handle, so a throw never escapes the module.

### Async

- No floating promises. Await them, or mark a deliberate fire-and-forget with `void`.
- Thread an `AbortSignal` through cancellable work; check it and stop when aborted.

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```ts
// Good
export function loadThing(input: unknown) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input: unknown) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

### Schema Definitions

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

## Testing

- Avoid mocks as much as possible, you shouldn't be using globalThis.\* at all unless it's the only option.
- Test actual implementation, do not duplicate logic into tests
- Run `bun test` from the repo root, or from a package directory like `packages/core` to scope it.

## Type Checking

- Run `bun run typecheck` from the repo root, or `bunx tsc -p packages/<name>` to check one package.