// Folders of the plugin's own to rebase a stack in: git rebases in a working tree, and yours stay out of it until all of it went
// well (move.ts). Each is a worktree under `.claude/worktrees` in the repo's main folder, which Orca leaves out of its
// workspaces, and Claude Code's own are there too.
//   run-<pid>-<n>   Restack's or Update's, while it runs. It's on no branch, and the branches move only once all of it went
//                   well, so one that was cut off has changed nothing and its folder can go.
//   claude-<key>    Claude Code's, with a conflict to resolve in a stack that isn't checked out. It's kept until its terminal is closed and nothing is halfway.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ASIDE, isAside, parseStackBranch } from './names'
import { isRebasing, type Git } from './stack'
import { listWorktrees } from './worktrees'

/** Git with settings of ours for one command. */
const withConfig = (git: Git, settings: string[]): Git => (cwd, args, env, input) => git(cwd, [...settings.flatMap((setting) => ['-c', setting]), ...args], env, input)
/** The repo's hooks are for its own folders: a post-checkout that installs packages has no business here. */
export const quietly = (git: Git) => withConfig(git, ['core.hooksPath=/dev/null', 'rebase.updateRefs=false'])
/**
 * A run's folder has no files in it but the .gitattributes, which say how to merge. A rebase needs no others until it conflicts,
 * and then the run ends. So it's as quick in a big repo, and what the repo does to files as it checks them out (line endings,
 * LFS, encryption) can't make them look edited.
 */
const withoutFiles = (git: Git) => withConfig(quietly(git), ['core.sparseCheckout=true', 'core.sparseCheckoutCone=false', 'index.sparse=false'])
const KEPT = '.gitattributes\n'

const gitDirOf = async (git: Git, folder: string) => (await git(folder, ['rev-parse', '--absolute-git-dir'])).stdout
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const claudeName = (key: string) => `claude-${key}`
/** The runs of this process that are still at it. */
const running = new Set<string>()
let runs = 0

/** Where one of the stack's branches is halfway through a rebase of yours: git lists that folder as on no branch meanwhile. */
export async function whereRebasing(git: Git, repo: string, key: string): Promise<string | null> {
  for (const { path } of (await listWorktrees(git, repo)).filter(({ path, branch }) => !branch && !isAside(path) && existsSync(path))) {
    const gitDir = await gitDirOf(git, path)
    for (const kind of ['rebase-merge', 'rebase-apply']) {
      const head = join(gitDir, kind, 'head-name')
      if (existsSync(head) && parseStackBranch(readFileSync(head, 'utf8').trim().replace('refs/heads/', ''))?.key === key) return path
    }
  }
  return null
}

async function make(git: Git, repo: string, name: string, commit: string, { isEmpty = false } = {}): Promise<string> {
  const [main] = await listWorktrees(git, repo)
  const home = join(main.path, ...ASIDE)
  mkdirSync(home, { recursive: true })
  // Keeps all of it, this file too, out of the main folder's git status.
  writeFileSync(join(home, '.gitignore'), '*\n')
  const path = join(realpathSync(home), name)
  const made = await quietly(git)(repo, ['worktree', 'add', '-q', '--detach', ...(isEmpty ? ['--no-checkout'] : []), path, commit])
  if (made.code === 0) {
    if (isEmpty) await fillIndex(git, path)
    return path
  }
  await remove(git, repo, path)
  throw new Error(`Couldn't make a folder to rebase in: ${made.stderr || path}`)
}

async function fillIndex(git: Git, folder: string): Promise<void> {
  const info = join(await gitDirOf(git, folder), 'info')
  mkdirSync(info, { recursive: true })
  writeFileSync(join(info, 'sparse-checkout'), KEPT)
  await withoutFiles(git)(folder, ['read-tree', '-m', '-u', 'HEAD'])
}

/** Takes the folders above it too, when nothing else is in them. */
async function remove(git: Git, repo: string, path: string): Promise<void> {
  // Twice: once git no longer knows it, and with a submodule in it git won't take it before its files are gone.
  const removed = await git(repo, ['worktree', 'remove', '--force', path])
  rmSync(path, { recursive: true, force: true })
  if (removed.code !== 0) await git(repo, ['worktree', 'remove', '--force', path])
  const home = dirname(path)
  try {
    if (readdirSync(home).some((name) => name !== '.gitignore')) return
    rmSync(home, { recursive: true })
    rmdirSync(dirname(home))
    rmdirSync(dirname(dirname(home)))
  } catch {
    // Something else is in there.
  }
}

/** Does `work` with a git that runs in a folder at `commit`, which is gone again after. */
export async function inRunFolder<T>(git: Git, repo: string, commit: string, work: (run: (...args: string[]) => ReturnType<Git>) => Promise<T>): Promise<T> {
  const name = `run-${process.pid}-${++runs}`
  running.add(name)
  try {
    const folder = await make(git, repo, name, commit, { isEmpty: true })
    try {
      return await work((...args) => withoutFiles(git)(folder, args))
    } finally {
      await remove(git, repo, folder)
    }
  } finally {
    running.delete(name)
  }
}

/** Claude Code's terminal, kept in git's own folder for the worktree, so it goes with it. */
export type Terminal = { workspaceId: string; terminalId: string }
const noteIn = async (git: Git, folder: string) => join(await gitDirOf(git, folder), 'stacked-prs-terminal')

/** Makes Claude Code's folder for a stack, and starts it there. */
export async function inClaudeFolder(git: Git, repo: string, key: string, commit: string, start: (folder: string) => Promise<Terminal>): Promise<string> {
  const name = claudeName(key)
  // Until its terminal is noted, it looks like one that nobody needs.
  running.add(name)
  try {
    const folder = await make(git, repo, name, commit)
    try {
      writeFileSync(await noteIn(git, folder), JSON.stringify(await start(folder)))
      return folder
    } catch (error) {
      await remove(git, repo, folder)
      throw error
    }
  } finally {
    running.delete(name)
  }
}

export async function terminalOf(git: Git, folder: string): Promise<Terminal | null> {
  try {
    return JSON.parse(readFileSync(await noteIn(git, folder), 'utf8'))
  } catch {
    return null
  }
}

export async function claudeFolder(git: Git, repo: string, key: string): Promise<string | null> {
  return (await listWorktrees(git, repo)).find(({ path }) => isAside(path) && nameOf(path) === claudeName(key) && existsSync(path))?.path ?? null
}

/** Nothing in it would be lost: no rebase halfway, no changes, and every commit is on a branch. */
async function isDoneWith(git: Git, folder: string): Promise<boolean> {
  if ((await git(folder, ['status', '--porcelain'])).stdout || (await isRebasing(git, folder))) return false
  return (await git(folder, ['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes'])).stdout !== ''
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Removes the folders nobody needs any more: of runs that were cut off, and of Claude Code's once its terminal is closed. */
export async function tidy(git: Git, repo: string, isOpen: (terminal: Terminal) => Promise<boolean>): Promise<void> {
  for (const { path } of (await listWorktrees(git, repo)).filter(({ path }) => isAside(path))) {
    const name = nameOf(path)
    if (running.has(name)) continue
    const pid = Number(/^run-(\d+)-/.exec(name)?.[1])
    if (pid) {
      if (pid !== process.pid && isAlive(pid)) continue
    } else if (existsSync(path)) {
      const terminal = await terminalOf(git, path)
      if ((terminal && (await isOpen(terminal))) || !(await isDoneWith(git, path))) continue
    }
    await remove(git, repo, path)
  }
}

/** Gives up what Claude Code left halfway in its folder. The branches it had finished stay finished. */
export async function giveUp(git: Git, repo: string, key: string): Promise<void> {
  const folder = await claudeFolder(git, repo, key)
  if (!folder) return
  // Puts the branch it was on back first: it points nowhere until its rebase ends.
  if (await isRebasing(git, folder)) await git(folder, ['rebase', '--abort'])
  await remove(git, repo, folder)
}
