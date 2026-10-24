// A scripted provider for tests: each stream() call plays back the next turn, so
// the loop's failure paths (context_exceeded, malformed output) run without a model.

import type { ModelProvider, ProviderEvent } from "../provider"

export function createFakeProvider(turns: ProviderEvent[][], opts: { context_size?: number } = {}): ModelProvider {
  const queue = [...turns]
  return {
    name: "fake",
    supports_tools: true,
    context_size: opts.context_size,
    async *stream(_request, signal) {
      const events = queue.shift() ?? [{ type: "done", stop_reason: "end_turn" }]
      for (const event of events) {
        if (signal.aborted) return
        yield event
      }
    },
  }
}
