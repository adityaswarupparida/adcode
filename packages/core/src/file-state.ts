// Tracks which files a session has read, by modification time, so edits can
// require a prior read and detect changes made outside the agent since then.

export type FileState = {
  markRead(path: string, mtime: number): void
  readMtime(path: string): number | undefined
}

export function createFileState(): FileState {
  const mtimes = new Map<string, number>()
  return {
    markRead(path, mtime) {
      mtimes.set(path, mtime)
    },
    readMtime(path) {
      return mtimes.get(path)
    },
  }
}
