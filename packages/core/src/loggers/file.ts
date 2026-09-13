// A JSONL file sink: append each record as one timestamped JSON line, so the log
// is greppable and can be tailed while a run is in progress.

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { noopLogger, type Logger } from "../logger"

export function createFileLogger(path: string): Logger {
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    // Can't create the log directory; drop logging rather than fail the run.
    return noopLogger
  }
  return {
    log(record) {
      try {
        appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`)
      } catch {
        // A logging failure must never take down the run.
      }
    },
  }
}
