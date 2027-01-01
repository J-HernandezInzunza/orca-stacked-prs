// Moves a stack's branches to where they were rebased, and brings the workspaces you have open on them along.
//
// Git can't move a branch and the files of its workspace in one step. So that being cut off in between never leaves files that
// look like edits of yours, each workspace leaves its branch first:
//   1. Every workspace checks out the new commit, on no branch. `git switch` carries your changes over, or refuses when they're
//      in the way. It never overwrites them.
//   2. The branches move, all of them or none, and only from where they were read.
//   3. Every workspace goes back on its branch. That's the same commit by then, so no file changes. When step 1 or 2 failed it's
//      still the old one, and the files go back with it.
// A note in the repo's git dir says which workspaces are between 1 and 3, for `finishMoves` to put back after a crash.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
import { isAlive, quietly } from './aside'
import { isAside } from './names'
import type { Git } from './stack'
import { listWorktrees } from './worktrees'

/** `from` is null for a branch that's only on origin: it gets a local copy. */
export type Move = { branch: string; from: string | null; to: string }
type Workspace = { path: string; branch: string; from: string; to: string }

/** Moves all of them, or none and says why. */
export async function moveBranches(git: Git, repo: string, moves: Move[]): Promise<string | null> {
  const workspaces = (await openOn(git, repo, moves)).map(({ path, move }) => ({ path, branch: move.branch, from: move.from!, to: move.to }))
  const gone = workspaces.find(({ path }) => !existsSync(path))
  if (gone) return `${gone.branch} is checked out in ${gone.path}, which isn't there. If it's gone for good, run git worktree prune.`

  const closeNote = await writeNote(git, repo, workspaces)
  let stuck = workspaces
  try {
    const left: Workspace[] = []
    let problem: string | null = null
    for (const workspace of workspaces) {
      problem = await leaveBranch(git, workspace)
      if (problem) break
      left.push(workspace)
    }
    problem ??= await moveRefs(git, repo, moves)
    stuck = await goBack(git, left)
    if (problem) return [problem, ...stuck.map(howToGoBack)].join(' ')
    for (const { path, from, to } of left) await git(path, ['hook', 'run', '--ignore-missing', 'post-checkout', '--', from, to, '1'])
    return null
  } finally {
    closeNote({ isDone: !stuck.length })
  }
}

const howToGoBack = ({ path, branch }: Workspace) => `Your changes in ${path} keep it from going back. Commit or stash them, then run git switch ${branch} there.`

/** Your workspaces that have one of the branches checked out. */
async function openOn(git: Git, repo: string, moves: Move[]): Promise<{ path: string; move: Move }[]> {
  const open = (await listWorktrees(git, repo)).filter(({ path }) => !isAside(path))
  return open.flatMap(({ path, branch }) => moves.filter((move) => move.branch === branch).map((move) => ({ path, move })))
}

/** Step 1 for one workspace. Null when it went well. */
async function leaveBranch(git: Git, { path, branch, to }: Workspace): Promise<string | null> {
  if ((await branchIn(git, path)) !== branch) return `Another branch was checked out in ${path} meanwhile, so try again.`
  const left = await switchTo(git, path, ['--detach', to])
  return left.code === 0 ? null : whyNot(path, left.stderr ?? '')
}

/** Git lists the files that are in the way, each after a tab. */
function whyNot(path: string, stderr: string): string {
  const files = [...stderr.matchAll(/^\t(.+)$/gm)].map(([, file]) => file)
  if (files.length) return `Your ${files.join(', ')} in ${path} would be overwritten. Commit, stash or move it first.`
  return `Git couldn't update ${path}: ${stderr.split('\n')[0].replace(/^(fatal|error): /, '')}.`
}

/** Step 2. Null when it went well. */
async function moveRefs(git: Git, repo: string, moves: Move[]): Promise<string | null> {
  // The ones from step 1 are on no branch now.
  const [opened] = await openOn(git, repo, moves)
  if (opened) return `${opened.move.branch} was checked out in ${opened.path} meanwhile, so try again.`
  // One transaction. An old value of zeros says the branch mustn't be there yet.
  const lines = moves.map(({ branch, from, to }) => `update refs/heads/${branch} ${to} ${from ?? '0'.repeat(to.length)}\n`)
  const moved = await git(repo, ['update-ref', '-m', 'stacked-prs: rebase', '--stdin'], undefined, lines.join(''))
  if (moved.code !== 0) {
    const changed = moves.find(({ branch }) => moved.stderr?.includes(`'refs/heads/${branch}'`))
    return changed ? `${changed.branch} changed meanwhile, so try again.` : `Git couldn't move the branches: ${moved.stderr}`
  }
  for (const { branch, from } of moves) if (!from) await git(repo, ['branch', '-q', `--set-upstream-to=origin/${branch}`, branch])
  return null
}

/** Step 3, or its undoing after a failure: puts each workspace back on its branch. Returns the ones that couldn't go. */
async function goBack(git: Git, workspaces: Workspace[]): Promise<Workspace[]> {
  const stuck: Workspace[] = []
  for (const workspace of workspaces) {
    const { path, branch, to } = workspace
    // Gone, or you already checked something out there.
    if (!existsSync(path) || (await branchIn(git, path))) continue
    const ref = `refs/heads/${branch}`
    const head = await idOf(git, path, 'HEAD')
    if (head !== to) {
      // You committed in it just now: that belongs on the branch, when the branch has moved too. Anything else is yours to sort out.
      const isOnTop = (await git(path, ['merge-base', '--is-ancestor', to, head])).code === 0
      if (!isOnTop || (await git(path, ['update-ref', ref, head, to])).code !== 0) continue
    }
    // Pointing HEAD at it touches no file, and needs no lock that an editor's git status could be holding.
    const back = (await idOf(git, path, ref)) === head ? await git(path, ['symbolic-ref', 'HEAD', ref]) : await switchTo(git, path, ['--no-guess', branch])
    if (back.code !== 0) stuck.push(workspace)
  }
  return stuck
}

const branchIn = async (git: Git, path: string) => (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout
const idOf = async (git: Git, path: string, ref: string) => (await git(path, ['rev-parse', '--verify', '--quiet', ref])).stdout

/** Waits a little for whoever has the workspace's index: editors run git status all the time. */
async function switchTo(git: Git, path: string, target: string[]) {
  for (let tries = 1; ; tries++) {
    // Without the flag, git overwrites ignored files, like an .env.
    const result = await quietly(git)(path, ['switch', '-q', '--no-overwrite-ignore', ...target])
    if (result.code === 0 || tries === 10 || !result.stderr?.includes('index.lock')) return result
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** The moves of this process that are still at it. */
const moving = new Set<string>()
let count = 0
const notesIn = async (git: Git, repo: string) => join((await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout, 'stacked-prs-moves')

/** Returns what closes it: a note that isn't done stays, for `finishMoves`. */
async function writeNote(git: Git, repo: string, workspaces: Workspace[]): Promise<(how: { isDone: boolean }) => void> {
  if (!workspaces.length) return () => {}
  const home = await notesIn(git, repo)
  const name = `${process.pid}-${++count}.json`
  moving.add(name)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, name), JSON.stringify(workspaces))
  return ({ isDone }) => {
    moving.delete(name)
    if (isDone) removeNote(home, name)
  }
}

function readNote(path: string): Workspace[] {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // Cut off while it was being written, so before anything moved.
    return []
  }
}

function removeNote(home: string, name: string) {
  rmSync(join(home, name), { force: true })
  // Another move can have its note in there.
  if (!readdirSync(home).length) rmdirSync(home)
}

/** Puts back the workspaces of moves that were cut off: on the branch where it is now, moved or not. */
export async function finishMoves(git: Git, repo: string): Promise<void> {
  const home = await notesIn(git, repo)
  if (!existsSync(home)) return
  for (const name of readdirSync(home)) {
    if (isMoving(home, name)) continue
    const stuck = await goBack(git, readNote(join(home, name)))
    if (!stuck.length) removeNote(home, name)
  }
}

function isMoving(home: string, name: string): boolean {
  const pid = Number.parseInt(name)
  if (pid === process.pid) return moving.has(name)
  // After a restart of the computer, another program can have its number.
  const startedAt = Date.now() - uptime() * 1000
  return isAlive(pid) && statSync(join(home, name)).mtimeMs > startedAt
}
