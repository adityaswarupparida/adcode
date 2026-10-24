// Logging is injected as a port so the engine never depends on where logs go. The
// session and turn ids on each record let a reader stitch a run back together.

export type LogRecord = {
  kind: string
  session_id?: string
  turn?: number
  [key: string]: unknown
}

/**
 * A destination for log records. `log` must never throw: a logging failure must
 * not take down a run.
 */
export type Logger = {
  log(record: LogRecord): void
}

// Discards every record — the default, so core and tests never depend on a sink.
export const noopLogger: Logger = { log() {} }
