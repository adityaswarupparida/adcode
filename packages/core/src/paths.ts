import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

/**
 * The absolute, symlink-resolved path when `input` stays inside `root`; undefined
 * when it escapes (via `..`, an absolute path, or a symlink). SAFETY: existing
 * symlinks resolve before the containment check, so a link can't redirect outside.
 */
export function confine(root: string, input: string): string | undefined {
  const rootReal = realpathSync(root)
  const real = resolveExisting(resolve(rootReal, input))
  if (real !== rootReal && !real.startsWith(rootReal + "/")) return undefined
  return real
}

// Resolve symlinks in the portion of the path that exists, then re-append the
// part that doesn't (so a path being created is still confined).
function resolveExisting(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  if (parent === path) return path
  return join(resolveExisting(parent), basename(path))
}
