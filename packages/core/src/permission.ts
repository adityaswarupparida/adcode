// Every tool call passes through check() before it runs. `ask` is resolved by an
// injected asker, so the engine never touches a terminal.

import type { PermissionMode } from "@adcode/protocol"
import type { Tool } from "./tool"

export type Decision = { verdict: "allow" } | { verdict: "deny"; reason: string }

// A policy classifies a call without any I/O; `ask` defers to the asker.
export type PermissionPolicy = (tool: Tool, input: Record<string, unknown>) => "allow" | "deny" | "ask"

export type PermissionAsker = (tool: Tool, input: Record<string, unknown>) => Promise<"allow" | "deny">

export type PermissionEngine = {
  check(tool: Tool, input: Record<string, unknown>): Promise<Decision>
}

export function modePolicy(mode: PermissionMode): PermissionPolicy {
  return (tool) => {
    if (tool.read_only || mode === "full_access") return "allow"
    if (mode === "accept_edits" && tool.edits_files) return "allow"
    return "ask"
  }
}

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
