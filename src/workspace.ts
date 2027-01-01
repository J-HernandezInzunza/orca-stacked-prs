// One workspace of yours: what it has checked out, and taking it to something else without losing anything in it.
import { lstatSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { quietly } from './aside'
import type { Git } from './stack'

/** The branch it's on; empty for none. */
export const branchIn = async (git: Git, path: string) => (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout
export const idOf = async (git: Git, path: string, ref: string) => (await git(path, ['rev-parse', '--verify', '--quiet', ref])).stdout
const statusOf = async (git: Git, path: string) => (await git(path, ['status', '--porcelain'])).stdout

/** Git's messages in English, whatever the computer's language is: some are read below. */
export const ENGLISH = { LC_ALL: 'C' }
/** What git said, without its prefix and its advice. */
export const firstLine = (stderr: string) => stderr.split('\n')[0].replace(/^(fatal|error): /, '').replace(/\.$/, '') || 'it stopped'
/** The files that are in the way: git lists each after a tab. */
export const filesIn = (stderr: string) => [...stderr.matchAll(/^\t(.+)$/gm)].map(([, file]) => file).join(', ')
const whyNot = (path: string, stderr: string) => {
  const files = filesIn(stderr)
  return files ? `Your ${files} in ${path} would be overwritten. Commit, stash or move it first.` : `Git couldn't update ${path}: ${firstLine(stderr)}.`
}

/** Checks out a branch or commit. What you changed comes along, or stops it. Git's hooks run unless `git` is quiet. */
export async function switchTo(git: Git, path: string, target: string[]): Promise<{ isComplete: boolean; stderr: string }> {
  for (let tries = 1; ; tries++) {
    // Without these, git overwrites ignored files, like an .env, and what you changed in a submodule.
    const { code, stderr = '' } = await git(path, ['switch', '-q', '--no-overwrite-ignore', '--no-recurse-submodules', ...target], ENGLISH)
    // It says it went well even when it couldn't write some of the files.
    if (code === 0) return { isComplete: !/^error: /m.test(stderr), stderr }
    // Waits a little for whoever has the workspace's index: editors run git status all the time.
    if (tries === 10 || !stderr.includes('index.lock')) return { isComplete: false, stderr }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Takes a workspace to another branch. Null when it went well. */
export async function switchBranch(git: Git, path: string, branch: string): Promise<string | null> {
  const left = await switchTo(git, path, ['--no-guess', branch])
  return left.isComplete ? null : whyNot(path, left.stderr)
}

/** Takes a workspace off its branch, from `from` to `to`. Null when it went well; otherwise it's as it was. */
export async function detachTo(git: Git, path: string, { branch, from, to }: { branch: string; from: string; to: string }): Promise<string | null> {
  const before = await statusOf(git, path)
  const left = await switchTo(quietly(git), path, ['--detach', to])
  if (left.isComplete) return null
  const why = whyNot(path, left.stderr)
  if ((await statusOf(git, path)) === before) return why
  if (!(await branchIn(git, path))) {
    await git(path, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    await git(path, ['reset', '-q'])
  }
  await putFilesBack(git, path, from, to)
  // What stopped git can keep a file from going back too.
  return (await statusOf(git, path)) === before ? why : `${why} Not all of its files could go back: git status there says which. Your commits are safe.`
}

/**
 * For when git stopped in the middle of the files: a folder it may not write in, a full disk, a filter that failed. Puts the ones
 * it had got to back as `from` has them. Anything else in there, like a file you just saved, stays as it is.
 */
async function putFilesBack(git: Git, path: string, from: string, to: string): Promise<void> {
  const list = async (args: string[], env?: Record<string, string>) => new Set((await git(path, [...args, '--name-only', '-z'], env)).stdout.split('\0').filter(Boolean))
  const diff = ['diff', '--no-renames', '--ignore-submodules', from, to]
  const changed = await list(diff)
  const added = await list([...diff, '--diff-filter=A'])
  const deleted = await list([...diff, '--diff-filter=D'])
  const notAsInTo = await filesUnlike(git, path, to, list)

  const isThere = (file: string) => lstatSync(join(path, file), { throwIfNoEntry: false }) !== undefined
  const gotTo = [...changed].filter((file) => !isThere(file) || (!deleted.has(file) && !notAsInTo.has(file)))
  for (const file of gotTo) if (added.has(file)) rmSync(join(path, file), { force: true })
  const toRestore = gotTo.filter((file) => !added.has(file))
  if (toRestore.length) await git(path, ['checkout', '-q', from, '--pathspec-from-file=-', '--pathspec-file-nul'], { GIT_LITERAL_PATHSPECS: '1' }, toRestore.join('\0'))
}

/** The files that aren't in the folder as `commit` has them. Compared through an index of its own, so yours stays as it is. */
async function filesUnlike(git: Git, path: string, commit: string, list: (args: string[], env: Record<string, string>) => Promise<Set<string>>): Promise<Set<string>> {
  const index = join((await git(path, ['rev-parse', '--absolute-git-dir'])).stdout, 'stacked-prs-index')
  const env = { GIT_INDEX_FILE: index }
  await git(path, ['read-tree', commit], env)
  await git(path, ['update-index', '-q', '--refresh'], env)
  const unlike = await list(['diff-files'], env)
  rmSync(index, { force: true })
  return unlike
}

/** The newest commit you made in a workspace since it went to `to`. Null without one, or after a checkout of yours: that isn't ours to follow. */
export async function commitSince(git: Git, path: string, to: string): Promise<string | null> {
  const { stdout } = await git(path, ['log', '-g', '-n', '50', '--format=%H %gs', 'HEAD'])
  // Putting HEAD on a branch leaves a line that says nothing.
  const lines = stdout.split('\n').filter((line) => /^\w+ \S/.test(line))
  const before = lines.find((line) => !/^\w+ (commit|cherry-pick|revert)/.test(line))
  return before?.startsWith(to) && before !== lines[0] ? lines[0].split(' ')[0] : null
}
