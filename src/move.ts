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
import { existsSync } from 'node:fs'
import { quietly, whereRebasing } from './aside'
import { cutOffMoves, writeNote, type MovingWorkspace } from './move-notes'
import { isAside, parseStackBranch } from './names'
import { isRebasing, type Git } from './stack'
import { branchIn, commitSince, detachTo, ENGLISH, filesIn, firstLine, idOf, switchTo } from './workspace'
import { listWorktrees } from './worktrees'

/** `from` is null for a branch that's only on origin: it gets a local copy. */
export type Move = { branch: string; from: string | null; to: string }

/** Moves all of them and returns null, or none and says why. */
export async function moveBranches(git: Git, repo: string, moves: Move[]): Promise<string | null> {
  if (!moves.length) return null
  const workspaces = (await openOn(git, repo, moves)).map(({ path, move }) => ({ path, branch: move.branch, from: move.from!, to: move.to }))
  const closeNote = await writeNote(git, repo, workspaces)
  let isDone = false
  try {
    let problem: string | null = null
    for (const workspace of workspaces) problem ??= await leaveBranch(git, workspace)
    problem ??= await moveRefs(git, repo, moves)
    const { stuck, withCommit } = await goBack(git, workspaces)
    isDone = !stuck.length
    if (problem) {
      const moved = withCommit.length ? `Only ${withCommit.join(' and ')} moved, with the commit you just made there.` : 'No branch was moved.'
      return [problem, ...stuck, moved].join(' ')
    }
    for (const { path, from, to } of workspaces) await git(path, ['hook', 'run', '--ignore-missing', 'post-checkout', '--', from, to, '1'])
    return null
  } finally {
    closeNote({ isDone })
  }
}

/** Your workspaces that have one of the branches checked out. */
async function openOn(git: Git, repo: string, moves: Move[]): Promise<{ path: string; move: Move }[]> {
  const open = (await listWorktrees(git, repo)).filter(({ path }) => !isAside(path))
  return open.flatMap(({ path, branch }) => moves.filter((move) => move.branch === branch).map((move) => ({ path, move })))
}

/** Step 1 for one workspace. Null when it went well; otherwise it's as it was. */
async function leaveBranch(git: Git, { path, ...move }: MovingWorkspace): Promise<string | null> {
  const isAsRead = (await branchIn(git, path)) === move.branch && (await idOf(git, path, 'HEAD')) === move.from
  return isAsRead ? detachTo(git, path, move) : `${move.branch} changed in ${path} meanwhile, so try again.`
}

/** Step 2. Null when it went well. */
async function moveRefs(git: Git, repo: string, moves: Move[]): Promise<string | null> {
  // The ones from step 1 are on no branch now, so these are new.
  const [opened] = await openOn(git, repo, moves)
  if (opened) return `${opened.move.branch} was checked out in ${opened.path} meanwhile, so try again.`
  const rebasing = await whereRebasing(git, repo, parseStackBranch(moves[0].branch)!.key)
  if (rebasing) return `A rebase was started in ${rebasing} meanwhile. Finish or abort it first.`
  // One transaction. An old value of zeros says the branch mustn't be there yet.
  const lines = moves.map(({ branch, from, to }) => `update refs/heads/${branch} ${to} ${from ?? '0'.repeat(to.length)}\n`)
  const moved = await git(repo, ['update-ref', '-m', 'stacked-prs: rebase', '--stdin'], ENGLISH, lines.join(''))
  if (moved.code !== 0) {
    const stderr = moved.stderr ?? ''
    const changed = /but expected|already exists/.test(stderr) && moves.find(({ branch }) => stderr.includes(`'refs/heads/${branch}'`))
    return changed ? `${changed.branch} changed meanwhile, so try again.` : `Git couldn't move the branches: ${firstLine(stderr)}.`
  }
  for (const { branch, from } of moves) if (!from) await git(repo, ['branch', '-q', `--set-upstream-to=origin/${branch}`, branch])
  return null
}

/**
 * Step 3, or its undoing after a failure. `stuck` says why a workspace couldn't go back, and `withCommit` names the branches that
 * got a commit you made in between.
 */
async function goBack(git: Git, workspaces: MovingWorkspace[]): Promise<{ stuck: string[]; withCommit: string[] }> {
  const stuck: string[] = []
  const withCommit: string[] = []
  for (const { path, branch, from, to } of workspaces) {
    // Gone, never left, or you went on to something else there.
    if (!existsSync(path) || (await branchIn(git, path)) || (await isRebasing(git, path))) continue
    const head = await idOf(git, path, 'HEAD')
    if (head !== to) {
      if ((await commitSince(git, path, to)) !== head) continue
      // Your commit holds what's on the branch already, moved or not, so the branch can go to it.
      const ref = `refs/heads/${branch}`
      const tip = await idOf(git, path, ref)
      if ((tip !== to && tip !== from) || (await git(path, ['update-ref', ref, head, tip])).code !== 0) {
        stuck.push(`The commit you just made in ${path} is on no branch: run git switch -c <name> there to keep it.`)
        continue
      }
      withCommit.push(branch)
    }
    const why = await attach(git, path, branch, head)
    if (why) stuck.push(why)
  }
  return { stuck, withCommit }
}

/** Puts a workspace that's at `head` on its branch. Null when it went well. */
async function attach(git: Git, path: string, branch: string, head: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`
  if ((await idOf(git, path, ref)) === head) {
    // Touches no file, and needs no lock that an editor's git status could be holding.
    await git(path, ['symbolic-ref', 'HEAD', ref])
    // One you made since `head` was read is on no branch yet.
    const made = await commitSince(git, path, head)
    if (made) await git(path, ['update-ref', ref, made, head])
    return null
  }
  const back = await switchTo(quietly(git), path, ['--no-guess', branch])
  if (back.isComplete) return null
  const files = filesIn(back.stderr)
  return files
    ? `Your ${files} in ${path} keeps it from going back on ${branch}. Stash it, then run git switch ${branch} there.`
    : `Git couldn't put ${path} back on ${branch}: ${firstLine(back.stderr)}. Once that's solved, run git switch ${branch} there.`
}

/** Puts back the workspaces of moves that were cut off: on the branch where it is now, moved or not. */
export async function finishMoves(git: Git, repo: string): Promise<void> {
  for (const { workspaces, drop } of await cutOffMoves(git, repo)) {
    const { stuck } = await goBack(git, workspaces)
    if (!stuck.length) drop()
  }
}
