// Deletes one copy of a stack branch, local or origin, only while it is still the tip Close out
// checked; anything newer is kept. Each delete returns the command that puts it back.
import type { Git } from './stack'

export type DeleteResult = { ok: true; restore: string | null } | { ok: false; message: string }

/** The command that puts a deleted copy back. */
export const restoreCommand = (branch: string, side: 'local' | 'origin', tip: string) =>
  side === 'local' ? `git branch ${branch} ${tip}` : `git push origin ${tip}:refs/heads/${branch}`

/** Deletes the local branch if it's still at `tip`. Already gone is fine: nothing to restore. */
export async function deleteLocal(git: Git, repo: string, branch: string, tip: string): Promise<DeleteResult> {
  const now = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (now.code !== 0) return { ok: true, restore: null }
  if (now.stdout !== tip) return { ok: false, message: `${branch} has new commits since the check, so it was kept.` }
  // branch -D, not update-ref: it refuses a branch a worktree has checked out, and drops its config.
  const result = await git(repo, ['branch', '-D', branch])
  if (result.code !== 0) return { ok: false, message: result.stderr || `git branch -D exited ${result.code}` }
  return { ok: true, restore: restoreCommand(branch, 'local', tip) }
}

/** Deletes the branch on origin with a lease on `tip`: if anyone pushed to it since, nothing is deleted. */
export async function deleteOrigin(git: Git, repo: string, branch: string, tip: string): Promise<DeleteResult> {
  const ref = `refs/heads/${branch}`
  const result = await git(repo, ['push', `--force-with-lease=${ref}:${tip}`, 'origin', `:${ref}`])
  if (result.code === 0) return { ok: true, restore: restoreCommand(branch, 'origin', tip) }
  const stderr = result.stderr ?? ''
  if (/stale info|fetch first|rejected/.test(stderr)) {
    return { ok: false, message: `${branch} changed on origin since the check, so it was kept.` }
  }
  return { ok: false, message: stderr || `git push exited ${result.code}` }
}
