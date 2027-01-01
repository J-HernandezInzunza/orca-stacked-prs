// The repo's worktrees, as git lists them.
import { realpathSync } from 'node:fs'
import type { Git } from './stack'

/** `branch` is null for one that's on none, as it is halfway through a rebase. */
export type Worktree = { path: string; branch: string | null }

/**
 * A folder's real path, or the path as given when it's gone: git keeps listing a worktree whose folder
 * was deleted until it's pruned, and one stale entry mustn't stop the stack from being read.
 */
export function real(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Every worktree of the repo, its main folder first. The plugin's own (aside.ts) are among them. */
export async function listWorktrees(git: Git, repo: string): Promise<Worktree[]> {
  const { stdout } = await git(repo, ['worktree', 'list', '--porcelain'])
  return stdout.split('\n\n').filter(Boolean).map((entry) => {
    const [, path] = /^worktree (.+)$/m.exec(entry)!
    return { path: real(path), branch: /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? null }
  })
}
