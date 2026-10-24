// A shallow directory tree sent with every request, so the agent starts oriented
// instead of exploring. Because it rides in every request, it is capped and skips
// generated and vendored directories.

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
 * Undefined when `cwd` has nothing to list. Past `max_entries` the tree is partial
 * and says so, so a large repo can't blow the fixed overhead.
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
