// The permission gate. Every tool call passes through check() before it runs.
// The `ask` verdict is resolved by an injected asker, so the engine never
// touches a terminal.

import type { Tool } from "./tool"

export type Decision = { verdict: "allow" } | { verdict: "deny"; reason: string }

// A policy classifies a call without any I/O; `ask` defers to the asker.
export type PermissionPolicy = (tool: Tool, input: Record<string, unknown>) => "allow" | "deny" | "ask"

export type PermissionAsker = (tool: Tool, input: Record<string, unknown>) => Promise<"allow" | "deny">

export type PermissionEngine = {
  check(tool: Tool, input: Record<string, unknown>): Promise<Decision>
}

// Read-only tools run without asking; everything else prompts.
export const defaultPolicy: PermissionPolicy = (tool) => (tool.read_only ? "allow" : "ask")

export function createPermissionEngine(policy: PermissionPolicy, ask: PermissionAsker): PermissionEngine {
  return {
    async check(tool, input) {
      const verdict = policy(tool, input)
      if (verdict === "allow") return { verdict: "allow" }
      if (verdict === "deny") return { verdict: "deny", reason: "denied by policy" }
      const answer = await ask(tool, input)
      if (answer === "allow") return { verdict: "allow" }
      return { verdict: "deny", reason: "denied by user" }
    },
  }
}
