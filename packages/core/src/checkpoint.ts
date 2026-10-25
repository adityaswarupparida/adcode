// Snapshots of the working tree as git tree objects. They are written through a
// scratch index, so the user's staging area, branches and stashes stay untouched.
// The trees are unreferenced, so `git gc` eventually prunes old ones.

import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parsePatch } from "diff"
import type { FileChange, ToolDisplay } from "@adcode/protocol"
import { hunksDisplay } from "./diff"

/**
 * Captures and restores whole-tree snapshots of a git repository. Snapshots honour
 * .gitignore and include untracked files, so changes made through bash are caught
 * as well as edits.
 */
export type Checkpoints = {
  snapshot(): Promise<string | undefined>
  changes(before: string, after: string): Promise<FileChange[]>
  diff(before: string, after: string): Promise<ToolDisplay[]>
  // Puts every file back as it was in `tree`, deleting files created since.
  restore(tree: string): Promise<boolean>
}

/** Checkpoints for the repository containing `cwd`; undefined outside a git repo. */
export async function openCheckpoints(cwd: string): Promise<Checkpoints | undefined> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"])
  const git_dir = await git(cwd, ["rev-parse", "--absolute-git-dir"])
  if (!root.ok || !git_dir.ok) return undefined
  const top = root.stdout.trim()
  const index = join(git_dir.stdout.trim(), "index")

  const snapshot = async () => {
    const scratch = join(tmpdir(), `adcode-index-${crypto.randomUUID()}`)
    // Seeding from the real index lets git skip re-hashing files it already knows.
    const real = Bun.file(index)
    if (await real.exists()) await Bun.write(scratch, real)
    const env = { GIT_INDEX_FILE: scratch }
    const added = await git(top, ["add", "--all"], env)
    const tree = added.ok ? await git(top, ["write-tree"], env) : added
    rmSync(scratch, { force: true })
    return tree.ok ? tree.stdout.trim() : undefined
  }

  return {
    snapshot,

    async changes(before, after) {
      const numstat = await git(top, ["diff", "--numstat", "--no-renames", before, after])
      if (!numstat.ok) return []
      return numstat.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [added = "0", removed = "0", ...path] = line.split("\t")
          return { path: path.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 }
        })
    },

    async diff(before, after) {
      const patch = await git(top, ["diff", "--no-color", "--no-renames", before, after])
      if (!patch.ok) return []
      return parsePatch(patch.stdout).map((file) =>
        hunksDisplay(stripPrefix(file.newFileName === "/dev/null" ? file.oldFileName : file.newFileName), file.hunks),
      )
    },

    async restore(tree) {
      const current = await snapshot()
      if (!current) return false
      const status = await git(top, ["diff", "--name-status", "--no-renames", "-z", tree, current])
      if (!status.ok) return false
      // -z output alternates status and path, each NUL-terminated.
      const fields = status.stdout.split("\0").filter(Boolean)
      const created: string[] = []
      const changed: string[] = []
      for (let index = 0; index + 1 < fields.length; index += 2) {
        const path = fields[index + 1]!
        if (fields[index] === "A") created.push(path)
        else changed.push(path)
      }
      for (const path of created) rmSync(join(top, path), { force: true })
      if (changed.length === 0) return true

      const scratch = join(tmpdir(), `adcode-index-${crypto.randomUUID()}`)
      const env = { GIT_INDEX_FILE: scratch }
      const read = await git(top, ["read-tree", tree], env)
      const checkout = read.ok ? await git(top, ["checkout-index", "--force", "--", ...changed], env) : read
      rmSync(scratch, { force: true })
      return checkout.ok
    },
  }
}

// git prints paths as a/… and b/…; the display wants them repository-relative.
function stripPrefix(name: string | undefined): string {
  if (!name) return ""
  return name.replace(/^[ab]\//, "")
}

// A missing git binary makes spawn throw; that reads as a failed command.
async function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "ignore" })
    const stdout = await new Response(proc.stdout).text()
    return { ok: (await proc.exited) === 0, stdout }
  } catch {
    return { ok: false, stdout: "" }
  }
}
