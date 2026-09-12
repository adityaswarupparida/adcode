// A shallow map of the repository — its directory tree — built once at startup and
// sent as fixed grounding, so the agent lands oriented instead of exploring the
// whole repo to find its bearings. It rides in every request, so it is capped and
// skips generated and vendored directories.

const IGNORED = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".adcode",
  "coverage",
  ".cache",
  ".turbo",
])

const MAX_ENTRIES = 200

/**
 * Build a compact directory tree of `cwd` for the agent's opening context, or
 * undefined when the directory has no listable files. Caps at `max_entries` files
 * so a large repo can't blow the fixed overhead; the tree is then partial and says
 * so, which is honest grounding rather than a guarantee of completeness.
 */
export async function buildRepoMap(cwd: string, max_entries = MAX_ENTRIES): Promise<string | undefined> {
  const paths: string[] = []
  let truncated = false
  for await (const relative of new Bun.Glob("**/*").scan({ cwd, onlyFiles: true })) {
    if (relative.split("/").some((segment) => IGNORED.has(segment))) continue
    if (paths.length >= max_entries) {
      truncated = true
      break
    }
    paths.push(relative)
  }
  if (paths.length === 0) return undefined

  paths.sort()
  const heading = truncated
    ? `Repository map (${cwd}, first ${paths.length} files):`
    : `Repository map (${cwd}):`
  return `${heading}\n${renderTree(paths)}`
}

// Fold sorted paths into a nested map, then print it as an indented tree with a
// trailing slash on directories.
function renderTree(paths: string[]): string {
  type Node = Map<string, Node>
  const root: Node = new Map()
  for (const path of paths) {
    let node = root
    for (const segment of path.split("/")) {
      let child = node.get(segment)
      if (!child) {
        child = new Map()
        node.set(segment, child)
      }
      node = child
    }
  }

  const lines: string[] = []
  const walk = (node: Node, depth: number) => {
    for (const name of [...node.keys()].sort()) {
      const child = node.get(name)!
      lines.push(`${"  ".repeat(depth)}${child.size > 0 ? `${name}/` : name}`)
      walk(child, depth + 1)
    }
  }
  walk(root, 0)
  return lines.join("\n")
}
