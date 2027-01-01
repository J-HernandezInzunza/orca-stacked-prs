// Builds throwaway git repos for tests: a bare origin and a clone of it, in a temp dir.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type Fixture = {
  /** The clone the stack lives in; the workspace's folder. */
  repo: string
  git: (...args: string[]) => string
  /** Commits a new file on the current branch. */
  commit: (name: string) => void
  /** Adds another worktree of the clone with `branch` checked out; returns its path. */
  worktree: (branch: string) => string
  cleanup: () => void
}

/** A clone whose origin has `defaultBranch` with one commit. */
export function makeFixture(defaultBranch = 'develop'): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stacked-prs-')))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const run = (cwd: string, args: string[], dates = {}) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      // What git says when it fails is in the error.
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
        ...dates
      }
    }).trim()

  run(root, ['init', '-q', '--bare', '-b', defaultBranch, origin])
  run(root, ['clone', '-q', origin, repo])
  const git = (...args: string[]) => run(repo, args)
  // The worker reads user.email to tell your commits from others'; without this it reads the real one.
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  // Each a second after the last, and all before now: a test that amends or rebases one does so later, as people do.
  let clock = Math.floor(Date.now() / 1000) - 3600
  const commit = (name: string) => {
    writeFileSync(join(repo, name), name)
    git('add', name)
    const date = process.env.GIT_COMMITTER_DATE ?? `@${++clock} +0000`
    run(repo, ['commit', '-q', '-m', name], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
  }
  commit('base')
  git('push', '-q', 'origin', defaultBranch)

  let worktrees = 0
  const worktree = (branch: string) => {
    const path = join(root, `wt${++worktrees}`)
    git('worktree', 'add', '-q', path, branch)
    return path
  }
  return { repo, git, commit, worktree, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/**
 * Changes `branch` on origin the way Bitbucket or a teammate would, then fetches: `change` runs on a
 * scratch branch at origin's tip, and what it leaves is pushed. Local branches don't move.
 */
export function changeOnOrigin(f: Fixture, branch: string, change: () => void): void {
  const back = f.git('branch', '--show-current')
  f.git('checkout', '-q', '-B', 'origin-scratch', `refs/remotes/origin/${branch}`)
  change()
  f.git('push', '-q', 'origin', `origin-scratch:${branch}`)
  f.git('checkout', '-q', back)
  f.git('branch', '-q', '-D', 'origin-scratch')
  f.git('fetch', '-q', '--prune', 'origin')
}

/** Bitbucket merging `from`'s PR into `into` with a merge commit, then (by default) deleting `from` on origin. */
export function mergeOnOrigin(f: Fixture, from: string, into: string, { deleteSource = true } = {}): void {
  changeOnOrigin(f, into, () => f.git('merge', '-q', '--no-ff', '-m', `Merged in ${from}`, `refs/remotes/origin/${from}`))
  if (deleteSource) {
    f.git('push', '-q', 'origin', `:${from}`)
    f.git('fetch', '-q', '--prune', 'origin')
  }
}

/** `<key>_1..<count>` stacked on the default branch, each with one commit, pushed; ends on the top. */
export function makeStack(f: Fixture, key: string, count: number, { push = true } = {}): void {
  for (let n = 1; n <= count; n++) {
    f.git('checkout', '-q', '-b', `${key}_${n}`)
    f.commit(`${key}-${n}`)
    if (push) f.git('push', '-q', '-u', 'origin', `${key}_${n}`)
  }
}

/** Makes commits in one second, as a script or an agent can. */
export function inOneSecond(make: () => void): void {
  process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = '@1750000000 +0000'
  try {
    make()
  } finally {
    delete process.env.GIT_AUTHOR_DATE
    delete process.env.GIT_COMMITTER_DATE
  }
}
