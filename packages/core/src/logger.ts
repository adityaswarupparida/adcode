// Structured logging, injected as a port so the engine never depends on where the
// logs go. A record names an event (`kind`) and carries event-specific data;
// correlation ids (session, turn) let a reader stitch a run back together.

export type LogRecord = {
  kind: string
  session_id?: string
  turn?: number
  [key: string]: unknown
}

/**
 * A destination for log records. Implementations decide where records go — a file,
 * nothing, or a remote collector. `log` must never throw: a logging failure cannot
 * be allowed to take down a run.
 */
export type Logger = {
  log(record: LogRecord): void
}

// Discards every record — the default, so core and tests never depend on a sink.
export const noopLogger: Logger = { log() {} }
