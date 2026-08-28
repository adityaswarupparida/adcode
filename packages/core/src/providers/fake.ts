// A scripted provider for tests: each call to stream() plays back the next
// scripted turn. This is the DI seam that lets the loop be tested with no
// network and no model — including failure paths that are hard to trigger for
// real (context_exceeded, malformed output).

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
