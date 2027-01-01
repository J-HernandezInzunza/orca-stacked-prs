// Restack: re-chain each branch of the stack onto the one below.
// Update from develop: fetch, drop branches already in the default branch, land the rest on it.
// Push: send the branches whose local tip differs from origin, each with a lease on the origin tip
// we last saw. All refuse rather than guess, and none touches the default branch.
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isAside, parseStackBranch, SET_BASE } from './names'
import type { PrInfo } from './pr-host'
import type { PrsView } from './protocol'
import { inRunFolder, whereRebasing } from './aside'
import { deleteLocal, deleteOrigin } from './cleanup'
import { moveBranches } from './move'
import { commitsOnlyIn, discoverStack, forkPoint, type Git, type KeyedStack, type StackEntry } from './stack'
import { foldable, parentLost } from './tree'
import { idOf, switchBranch } from './workspace'
import { listWorktrees, real } from './worktrees'

export type RestackRefusal =
  | 'no-stack'
  | 'rebase-in-progress'
  | 'dirty'
  | 'other-worktree'
  | 'missing-parent'
  | 'squash-merged'
  | 'merged-into-parent'
  | 'no-default'
  | 'fetch-failed'
  /** A branch moved while the stack was rebased, or something in a workspace on it was in the way. */
  | 'changed'
  /** Git stopped for something other than a conflict. */
  | 'git-failed'
  /** Claude Code's folder for the stack is still there: with something halfway in it, or with its terminal open. */
  | 'left-halfway'
  | 'claude-there'

/**
 * Claude Code in its terminal, the workspace that's in, and the branches it's to put on their parents. `folder` when it works in
 * one of its own, since none of them was checked out.
 */
export type HandedOver = { terminalId: string; branches: string[]; workspaceId?: string; folder?: string }

export type RestackResult =
  | { kind: 'done'; moved: string[]; /** Update only: branches already in the default branch. */ dropped?: string[] }
  | { kind: 'refused'; reason: RestackRefusal; detail: string }
  /** The rebase stopped on a conflict, before anything moved. */
  | {
      kind: 'conflict'
      detail: string
      /** The rebases to redo, in order (see RebaseStep), then back to `current`, the branch in the workspace it was run from. */
      redo: { branches: string[]; steps: RebaseStep[]; /** Null when none of them is checked out there. */ current: string | null }
      /** Set by the worker once Claude Code is resolving it (`_6`). */
      agent?: HandedOver
      /** Why Claude Code couldn't be started, if it couldn't. */
      agentError?: string
      /**
       * Whether Claude Code can be offered for it: `available` (asked first, the default setting), `off`
       * (the setting says never), `missing` (not installed). Absent once it's been started.
       */
      claude?: 'available' | 'off' | 'missing'
    }

/**
 * One branch's rebase: `git rebase --onto <onto> <upstream> <branch>`, which moves only its own
 * commits (after `upstream`) onto `onto`; with no upstream, `git rebase <onto> <branch>`.
 */
export type RebaseStep = { branch: string; onto: string; upstream: string | null }

export type PushResult = {
  pushed: string[]
  failed: { branch: string; message: string }[]
  /** Nothing was pushed: origin's default branch moved past the stack's base since its last Update. */
  staleBase?: StaleBase
  /** Nothing was pushed: origin has commits these branches lack, which a push would overwrite. */
  held?: HeldBranch[]
  /** Nothing was pushed: these branches aren't on their parent (or it's unknown); Restack first. */
  notOnParent?: string[]
  /** Nothing was pushed: these branches' PRs merged into their parent; keep or undo that first. */
  mergedInto?: { branch: string; into: string }[]
}
/** `commits` as `<short id> <subject>`; `canTake` when the local branch has nothing origin lacks. */
export type HeldBranch = { branch: string; commits: string[]; canTake: boolean }
/** What Keep, Undo or Take origin's did, or why it did nothing. */
export type FixResult = { ok: true; detail: string } | { ok: false; message: string }
/** The lowest unmerged branch, and how far behind origin's default branch it is. */
export type StaleBase = { branch: string; defaultBranch: string; behind: number }

/** One branch's step while an action runs; `from`/`to` are short commit ids (for a push, origin's). */
export type ProgressEvent = {
  branch: string
  phase: 'rebasing' | 'rebased' | 'pushing' | 'pushed' | 'failed' | 'resolving'
  from?: string
  to?: string
  message?: string
}
export type OnProgress = (event: ProgressEvent) => void
const silent: OnProgress = () => {}

const names = (entries: StackEntry[]) => entries.map((e) => e.branch).join(', ')

async function rebaseInProgress(git: Git, repo: string): Promise<boolean> {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const path = (await git(repo, ['rev-parse', '--git-path', dir])).stdout
    if (existsSync(isAbsolute(path) ? path : join(repo, path))) return true
  }
  return false
}

type Refused = Extract<RestackResult, { kind: 'refused' }>

const NO_STACK: Refused = { kind: 'refused', reason: 'no-stack', detail: 'This branch is not part of a stack.' }
const NO_BASE: Refused = { kind: 'refused', reason: 'no-default', detail: `No base branch found on origin. ${SET_BASE}` }

/** Checks on a working tree: nothing in it is halfway, and everything is committed. */
export async function checkWorkingTree(git: Git, repo: string): Promise<Refused | null> {
  if (await rebaseInProgress(git, repo)) {
    return { kind: 'refused', reason: 'rebase-in-progress', detail: 'A rebase is already in progress here.' }
  }
  if ((await git(repo, ['status', '--porcelain'])).stdout) {
    return { kind: 'refused', reason: 'dirty', detail: 'Commit or stash your changes first.' }
  }
  return null
}

/** Checks on your workspaces that have one of `entries` checked out. Update runs these before it fetches. */
async function checkWorkspaces(git: Git, repo: string, entries: StackEntry[]): Promise<Refused | null> {
  if (!entries.length) return null
  const { key } = parseStackBranch(entries[0].branch)!
  const halfway = await whereRebasing(git, repo, key)
  if (halfway) return { kind: 'refused', reason: 'rebase-in-progress', detail: `A rebase of ${key} is in progress in ${halfway}. Finish or abort it first.` }
  const dirty: string[] = []
  const seen = new Map<string, string>()
  for (const { path, branch } of await listWorktrees(git, repo)) {
    if (isAside(path) || !branch || !entries.some((e) => e.branch === branch)) continue
    const other = seen.get(branch)
    if (other) return { kind: 'refused', reason: 'other-worktree', detail: `${branch} is checked out in both ${other} and ${path}. Switch one of them to another branch first.` }
    seen.set(branch, path)
    if (!existsSync(path)) return { kind: 'refused', reason: 'other-worktree', detail: `${branch} is checked out in ${path}, which isn't there. If it's gone for good, run git worktree prune.` }
    if ((await git(path, ['status', '--porcelain'])).stdout) dirty.push(path)
  }
  if (!dirty.length) return null
  const isHere = dirty.length === 1 && dirty[0] === real(repo)
  return { kind: 'refused', reason: 'dirty', detail: `Commit or stash your changes ${isHere ? '' : `in ${dirty.join(' and ')} `}first.` }
}

/** Checks on the branches about to move. */
function checkBranches(entries: StackEntry[], byBranch: Record<string, PrInfo> = {}): Refused | null {
  const mergedIn = entries.filter((e) => e.mergedInto)
  if (mergedIn.length) {
    return {
      kind: 'refused',
      reason: 'merged-into-parent',
      detail: mergedIn.map((e) => `${e.branch} was merged into ${e.mergedInto} on origin`).join('; ') +
        '. Keep the merge or undo it first.'
    }
  }
  const orphaned = entries.filter((e) => parentLost(e, byBranch[e.branch]))
  if (orphaned.length) {
    return {
      kind: 'refused',
      reason: 'missing-parent',
      detail: `No parent found for ${names(orphaned)}: the branch below is gone and not in the default branch. If it was squash-merged, rebase onto the default branch by hand.`
    }
  }
  return null
}

/**
 * A bottom above `_1` (its stack carries on from another repo) looks the same in git as one whose
 * parent was squash-merged and then deleted everywhere. Its open PR still targeting another
 * branch tells them apart; without PRs, it's taken as a bottom.
 */
function checkBottomPr(bottom: StackEntry | undefined, defaultBranch: string, byBranch: Record<string, PrInfo>): Refused | null {
  if (!bottom || bottom.position === 1 || bottom.parentReason !== 'default') return null
  const pr = byBranch[bottom.branch]
  if (!pr || pr.state !== 'OPEN' || pr.destination === defaultBranch) return null
  return {
    kind: 'refused',
    reason: 'missing-parent',
    detail: `${bottom.branch}'s PR targets ${pr.destination}, which is gone and not in ${defaultBranch}. If it was squash-merged, rebase onto ${defaultBranch} by hand.`
  }
}

/** The merged branch `bottom` was built on, as a ref, when its parent fell through to the default branch. */
function mergedBelow(entries: StackEntry[], bottom: StackEntry | undefined): string | null {
  if (bottom?.parentReason !== 'merged-previous') return null
  const below = entries.filter((e) => e.position < bottom.position).pop()
  if (!below) return null
  return refOf(below)
}

/** Where a branch is read: here, or on origin when that's the only place it is. */
const refOf = ({ branch, local }: StackEntry) => (local ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`)

/**
 * The rebase for each branch in `chain`, bottom up: the first onto `base` (Update: the default
 * branch), from where it leaves `builtOn` when given, or, without a base, onto its parent like the
 * rest. Each moves only its own commits (from its fork point on its parent), so a fix on a middle branch reaches the ones above it, and a branch
 * left on an old copy of its parent comes back onto the new one. Worked out before anything moves.
 */
async function planSteps(
  git: Git,
  repo: string,
  chain: StackEntry[],
  base: string | null,
  defaultRef: string | null,
  builtOn: string | null = null,
  below: StackEntry | null = null
): Promise<RebaseStep[]> {
  const steps: RebaseStep[] = []
  for (const [i, entry] of chain.entries()) {
    if (i === 0 && base) {
      // Built on a squash-merged branch, it leaves that one's commits behind: the squash has them.
      const upstream = builtOn ? await forkPoint(git, repo, refOf(entry), builtOn, defaultRef) : null
      steps.push({ branch: entry.branch, onto: base, upstream })
      continue
    }
    const parent = entry.parent!
    const branchRef = refOf(entry)
    // Its parent is the branch before it, or the one before the chain.
    const parentEntry = (i ? chain[i - 1] : below) ?? entry
    const parentRef = parentEntry.branch === parent ? refOf(parentEntry) : `refs/heads/${parent}`
    const upstream =
      (await forkPoint(git, repo, branchRef, parentRef, defaultRef)) ??
      (await git(repo, ['merge-base', branchRef, parentRef])).stdout
    steps.push({ branch: entry.branch, onto: parent, upstream })
  }
  return steps
}

const ontoRef = (onto: string) => (onto.startsWith('origin/') ? `refs/remotes/${onto}` : `refs/heads/${onto}`)

/** Branch → commit. */
type Tips = Map<string, string>
type Stopped = { branch: string; isConflict: boolean; detail: string }

/** Runs `steps` in a folder of the plugin's own, skipping a branch already on its target. It moves no branch: `after` says where they go. */
async function rebaseAside(git: Git, repo: string, steps: RebaseStep[], before: Tips, onProgress: OnProgress): Promise<{ after: Tips; stopped?: Stopped }> {
  const after: Tips = new Map()
  return inRunFolder(git, repo, before.get(steps[0].branch)!, async (run) => {
    for (const { branch, onto, upstream } of steps) {
      const from = before.get(branch)!
      const target = after.get(onto) ?? before.get(onto) ?? (await idOf(git, repo, ontoRef(onto)))
      if ((await git(repo, ['merge-base', '--is-ancestor', target, from])).code === 0) continue
      onProgress({ branch, phase: 'rebasing', from: from.slice(0, 7) })
      const rebased = await run('rebase', '-q', '--merge', ...(upstream ? ['--onto', target, upstream, from] : [target, from]))
      if (rebased.code !== 0) {
        // Git also stops when it can't sign a commit, say: nothing for anyone to resolve.
        const isConflict = (await run('ls-files', '--unmerged')).stdout !== ''
        return { after, stopped: { branch, isConflict, detail: rebased.stderr || rebased.stdout } }
      }
      const to = (await run('rev-parse', 'HEAD')).stdout
      if (to === from) continue
      after.set(branch, to)
      onProgress({ branch, phase: 'rebased', from: from.slice(0, 7), to: to.slice(0, 7) })
    }
    return { after }
  })
}

/**
 * Nothing of yours moves until every rebase went well. Then all the branches do, with your workspaces on them (move.ts).
 * `current` is for a conflict's `redo`.
 */
async function rebase(git: Git, repo: string, steps: RebaseStep[], entries: StackEntry[], current: string | null, onProgress: OnProgress): Promise<RestackResult> {
  const refused = await checkWorkspaces(git, repo, entries.filter((e) => steps.some((s) => s.branch === e.branch)))
  if (refused) return refused
  const before: Tips = new Map()
  for (const entry of entries) before.set(entry.branch, await idOf(git, repo, refOf(entry)))

  const { after, stopped } = await rebaseAside(git, repo, steps, before, onProgress)
  const fail = (branches: string[], message: string) => branches.forEach((branch) => onProgress({ branch, phase: 'failed', message }))
  if (stopped) {
    const { branch, isConflict, detail } = stopped
    fail([...after.keys(), branch], `${isConflict ? 'conflict' : 'git failed'}; nothing was moved`)
    if (isConflict) return { kind: 'conflict', detail, redo: { branches: steps.map((s) => s.branch), steps, current } }
    return { kind: 'refused', reason: 'git-failed', detail: `Git couldn't rebase ${branch}: ${detail} No branch was moved.` }
  }

  const moves = entries.filter((e) => after.has(e.branch)).map(({ branch, local }) => ({ branch, from: local ? before.get(branch)! : null, to: after.get(branch)! }))
  const problem = await moveBranches(git, repo, moves)
  if (!problem) return { kind: 'done', moved: moves.map((m) => m.branch) }
  fail([...after.keys()], problem)
  return { kind: 'refused', reason: 'changed', detail: problem }
}

/** Copies here of the branches that are only on origin: `git rebase` moves a local one. */
export async function makeLocal(git: Git, repo: string, entries: StackEntry[]): Promise<void> {
  for (const { branch, local } of entries) if (!local) await git(repo, ['branch', '-q', '--track', branch, `origin/${branch}`])
}

/** `prs`, when given, catch a branch that skips a gap but whose PR targets the gap. */
export async function restack(
  git: Git,
  repo: string,
  onProgress: OnProgress = silent,
  prs: PrsView | null = null,
  key?: string
): Promise<RestackResult> {
  const stack = await discoverStack(git, repo, key)
  if (stack.kind !== 'stack') return NO_STACK
  // Merged branches are done; the lowest unmerged branch is the base.
  const entries = stack.entries.filter((e) => !e.inDefault)
  const byBranch = prs?.kind === 'ok' ? prs.byBranch : {}
  if (!stack.defaultBranch) return NO_BASE
  const refused = checkBranches(entries, byBranch)
  if (refused) return refused
  if (entries.length < 2) return { kind: 'done', moved: [] }

  // The lowest branch stays where it is; Update from develop is what moves it.
  const upper = entries.slice(1)
  if (!upper.some((e) => (e.behind ?? 0) > 0)) return { kind: 'done', moved: [] }
  const steps = await planSteps(git, repo, upper, null, `refs/remotes/origin/${stack.defaultBranch}`, null, entries[0])
  return rebase(git, repo, steps, entries, stack.current, onProgress)
}

export async function fetchOrigin(git: Git, repo: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const fetched = await git(repo, ['fetch', '--prune', '--quiet', 'origin'])
  return fetched.code === 0 ? { ok: true } : { ok: false, message: fetched.stderr || `git fetch exited ${fetched.code}` }
}

/**
 * Fetches, then lands the stack on origin's default branch. Branches already in it drop out
 * (merged with a merge commit); a squash-merged one stops the update (Decision 5).
 */
export async function updateFromDefault(
  git: Git,
  repo: string,
  prs: PrsView | null,
  onProgress: OnProgress = silent,
  key?: string
): Promise<RestackResult> {
  const first = await discoverStack(git, repo, key)
  if (first.kind !== 'stack') return NO_STACK
  const refusedHere = await checkWorkspaces(git, repo, first.entries.filter((e) => !e.inDefault))
  if (refusedHere) return refusedHere

  const fetched = await fetchOrigin(git, repo)
  if (!fetched.ok) return { kind: 'refused', reason: 'fetch-failed', detail: fetched.message }
  const stack = await discoverStack(git, repo, key)
  if (stack.kind !== 'stack') return NO_STACK
  if (!stack.defaultBranch) {
    return NO_BASE
  }

  const byBranch = prs?.kind === 'ok' ? prs.byBranch : {}
  const lostMerges = stack.entries.filter((e) => foldable(e, byBranch[e.branch]))
  if (lostMerges.length) {
    return {
      kind: 'refused',
      reason: 'merged-into-parent',
      detail: lostMerges.map((e) => `${e.branch}'s PR merged into ${e.parent}, which doesn't have it`).join('; ') + '. Fold it back in first.'
    }
  }
  // A PR merged into its parent isn't a squash: checkBranches says what it is.
  const squashed = stack.entries.filter((e) => byBranch[e.branch]?.state === 'MERGED' && !e.inDefault && !e.mergedInto)
  if (squashed.length) {
    return {
      kind: 'refused',
      reason: 'squash-merged',
      detail: `${names(squashed)}: PR merged but its commits aren't in ${stack.defaultBranch}, so it was likely squash-merged. Rebase the branches above it onto ${stack.defaultBranch} by hand.`
    }
  }

  const dropped = stack.entries.filter((e) => e.inDefault).map((e) => e.branch)
  const chain = stack.entries.filter((e) => !e.inDefault)
  const refused = checkBranches(chain, byBranch) ?? checkBottomPr(chain[0], stack.defaultBranch, byBranch)
  if (refused) return refused
  if (!chain.length) return { kind: 'done', moved: [], dropped }

  const onto = `refs/remotes/origin/${stack.defaultBranch}`
  const onLatest = (await git(repo, ['merge-base', '--is-ancestor', onto, refOf(chain[0])])).code === 0
  if (onLatest && !chain.slice(1).some((e) => (e.behind ?? 0) > 0)) return { kind: 'done', moved: [], dropped }

  const steps = await planSteps(git, repo, chain, `origin/${stack.defaultBranch}`, onto, mergedBelow(stack.entries, chain[0]))
  const result = await rebase(git, repo, steps, chain, stack.current, onProgress)
  return result.kind === 'done' ? { ...result, dropped } : result
}

/**
 * The lowest unmerged branch, when origin's default branch has commits it lacks. Counted against the
 * default branch itself, not the branch's parent: a merged parent still on origin hides the move.
 */
async function staleBase(git: Git, repo: string, stack: Pick<KeyedStack, 'entries' | 'defaultBranch'>): Promise<StaleBase | null> {
  const base = stack.entries.find((e) => !e.inDefault)
  if (!base?.local || !stack.defaultBranch) return null
  const range = `refs/heads/${base.branch}..refs/remotes/origin/${stack.defaultBranch}`
  const counted = await git(repo, ['rev-list', '--count', range])
  const behind = counted.code === 0 ? Number(counted.stdout) : 0
  if (!behind) return null
  return { branch: base.branch, defaultBranch: stack.defaultBranch, behind }
}

/**
 * Pushes each branch whose local tip differs from origin. With `checkBase`, it fetches first and
 * pushes nothing if the default branch moved past the stack's base: those pushes would all be redone
 * after Update. A failed fetch doesn't stop it; the push reports its own failures.
 * It pushes nothing while a branch is merged into its parent, and nothing when a push would drop
 * commits only origin has, unless `overwrite`: a half-pushed stack is harder to fix than none.
 */
export async function push(
  git: Git,
  repo: string,
  onProgress: OnProgress = silent,
  { checkBase = false, overwrite = false, key }: { checkBase?: boolean; overwrite?: boolean; key?: string } = {}
): Promise<PushResult> {
  const result: PushResult = { pushed: [], failed: [] }
  if (checkBase) await fetchOrigin(git, repo)
  // Push moves refs, never HEAD: given a key, it pushes that stack from wherever HEAD is.
  const stack = key === undefined ? await discoverStack(git, repo) : await discoverStack(git, repo, key)
  if (stack.kind !== 'stack') return result
  const stale = checkBase ? await staleBase(git, repo, stack) : null
  if (stale) return { ...result, staleBase: stale }

  const mergedIn = stack.entries.filter((e) => e.mergedInto)
  if (mergedIn.length) return { ...result, mergedInto: mergedIn.map((e) => ({ branch: e.branch, into: e.mergedInto! })) }
  // A branch off its parent would push a PR missing what's below it: Restack first.
  const notOnParent = stack.entries.filter(
    (e) =>
      !e.inDefault &&
      (e.parentReason === 'missing' || (e.parent !== stack.defaultBranch && (e.behind ?? 0) > 0))
  )
  if (notOnParent.length) return { ...result, notOnParent: notOnParent.map((e) => e.branch) }
  const held = stack.entries.filter((e) => e.local && !e.inDefault && e.originOnly.length)
  if (held.length && !overwrite) {
    const canTake = (e: StackEntry) => git(repo, ['merge-base', '--is-ancestor', `refs/heads/${e.branch}`, `refs/remotes/origin/${e.branch}`])
    return {
      ...result,
      held: await Promise.all(
        held.map(async (e) => ({ branch: e.branch, commits: e.originOnly, canTake: (await canTake(e)).code === 0 }))
      )
    }
  }

  // Never re-create a merged branch that origin deleted.
  for (const entry of stack.entries.filter((e) => e.local && !e.inDefault)) {
    const local = (await git(repo, ['rev-parse', `refs/heads/${entry.branch}`])).stdout
    const seen = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${entry.branch}`])
    const expected = seen.code === 0 ? seen.stdout : ''
    if (expected === local) continue
    const from = expected ? (await git(repo, ['rev-parse', '--short=7', expected])).stdout : undefined
    const to = (await git(repo, ['rev-parse', '--short=7', local])).stdout
    onProgress({ branch: entry.branch, phase: 'pushing', from, to })
    // An empty lease means "must not exist on origin yet".
    const pushed = await git(repo, [
      'push',
      '--porcelain',
      `--force-with-lease=refs/heads/${entry.branch}:${expected}`,
      'origin',
      `refs/heads/${entry.branch}:refs/heads/${entry.branch}`
    ])
    if (pushed.code === 0) {
      result.pushed.push(entry.branch)
      onProgress({ branch: entry.branch, phase: 'pushed', from, to })
    } else {
      const message = pushed.stderr || pushed.stdout
      result.failed.push({ branch: entry.branch, message })
      onProgress({ branch: entry.branch, phase: 'failed', from, to, message })
    }
  }
  return result
}

type Found = { stack: KeyedStack; entry: StackEntry }

/** Fetches, then finds `branch` in the stack; the fixes below act on what origin has now. */
async function freshEntry(git: Git, repo: string, branch: string): Promise<Found | FixResult> {
  const { key } = parseStackBranch(branch)!
  const fetched = await fetchOrigin(git, repo)
  if (!fetched.ok) return { ok: false, message: fetched.message }
  const stack = await discoverStack(git, repo, key)
  if (stack.kind !== 'stack') return { ok: false, message: NO_STACK.detail }
  // Without one, work that already landed looks unmerged, and Undo would rewind origin over it.
  if (!stack.defaultBranch) return { ok: false, message: NO_BASE.detail }
  const entry = stack.entries.find((e) => e.branch === branch)
  if (!entry) return { ok: false, message: `${branch} is not part of this stack.` }
  return { stack, entry }
}

/** The branch merged into its parent, with that parent's entry. */
async function mergedPair(git: Git, repo: string, branch: string) {
  const found = await freshEntry(git, repo, branch)
  if ('ok' in found) return found
  const { stack, entry } = found
  const parent = stack.entries.find((e) => e.branch === entry.mergedInto)
  if (!parent) return { ok: false as const, message: `${branch} isn't merged into its parent on origin.` }
  return { stack, entry, parent }
}

/** Why `entry` can't leave the stack for `parent`, which takes its commits: its workspace then goes to `parent`. */
async function checkLeaving(git: Git, repo: string, { stack, entry }: Found, parent: StackEntry): Promise<FixResult | null> {
  // Git won't delete a branch that's checked out, or check out one that another workspace has.
  const inTheWay = [entry, ...(stack.current === entry.branch ? [parent] : [])].filter((e) => e.worktree)
  if (inTheWay.length) return { ok: false, message: inTheWay.map((e) => `${e.branch} is checked out in ${e.worktree}`).join('; ') }
  const refused = await checkWorkspaces(git, repo, [entry, parent])
  return refused && { ok: false, message: refused.detail }
}

/** Takes `entry` out of the stack, here and on origin, once `parent` has all of it. Null when it went well. */
async function removeMerged(git: Git, repo: string, { stack, entry }: Found, parent: StackEntry): Promise<FixResult | null> {
  const { branch } = entry
  const tip = await idOf(git, repo, `refs/heads/${branch}`)
  const isInParent = (await git(repo, ['merge-base', '--is-ancestor', tip, `refs/heads/${parent.branch}`])).code === 0
  if (!isInParent) return { ok: false, message: `${branch} has commits that ${parent.branch} doesn't, so it was kept.` }
  const problem = stack.current === branch ? await switchBranch(git, repo, parent.branch) : null
  if (problem) return { ok: false, message: problem }
  if (entry.onOrigin) {
    const seen = await idOf(git, repo, `refs/remotes/origin/${branch}`)
    const deleted = await deleteOrigin(git, repo, branch, seen)
    if (!deleted.ok) return deleted
  }
  const deleted = await deleteLocal(git, repo, branch, tip)
  return deleted.ok ? null : deleted
}

/** Moves local `branch` to origin's tip; only a fast-forward, so nothing local is lost. */
async function fastForward(git: Git, repo: string, entry: StackEntry): Promise<FixResult | null> {
  const refused = await checkWorkspaces(git, repo, [entry])
  if (refused) return { ok: false, message: refused.detail }
  const { branch } = entry
  const local = `refs/heads/${branch}`
  const origin = `refs/remotes/origin/${branch}`
  if ((await git(repo, ['merge-base', '--is-ancestor', local, origin])).code !== 0) {
    return { ok: false, message: `${branch} has commits origin doesn't. Push or drop them first.` }
  }
  const problem = await moveBranches(git, repo, [{ branch, from: await idOf(git, repo, local), to: await idOf(git, repo, origin) }])
  return problem ? { ok: false, message: problem } : null
}

/**
 * Keep a PR merged into its parent: the parent takes origin's copy (with the merge) and the merged
 * branch leaves the stack, here and on origin. Its commits are all in the parent, so nothing is lost.
 */
export async function keepMerge(git: Git, repo: string, branch: string): Promise<FixResult> {
  const found = await mergedPair(git, repo, branch)
  if ('ok' in found) return found
  const { parent } = found
  const failed = (await checkLeaving(git, repo, found, parent)) ?? (await fastForward(git, repo, parent))
  if (failed) return failed
  const kept = await removeMerged(git, repo, found, parent)
  if (kept) return kept
  return {
    ok: true,
    detail: `${parent.branch} now has ${branch} in it, and ${branch} is gone. Restack to put the branches above on ${parent.branch}, then Push.`
  }
}

/**
 * Undo a PR merged into its parent: origin's parent goes back to the local one, and the merged
 * branch is pushed again. Refused when origin's parent has anything else the two lack.
 */
export async function undoMerge(git: Git, repo: string, branch: string): Promise<FixResult> {
  const found = await mergedPair(git, repo, branch)
  if ('ok' in found) return found
  const { stack, parent } = found
  const defaultRef = stack.defaultBranch ? `refs/remotes/origin/${stack.defaultBranch}` : null
  const originParent = `refs/remotes/origin/${parent.branch}`
  const other = await commitsOnlyIn(git, repo, originParent, [`refs/heads/${parent.branch}`, `refs/heads/${branch}`], defaultRef)
  if (other.length) {
    return {
      ok: false,
      message: `Origin's ${parent.branch} also has ${other.join(', ')}, which ${branch} doesn't. Undoing would drop it.`
    }
  }
  const lease = async (b: string) => {
    const seen = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`])
    return seen.code === 0 ? seen.stdout : ''
  }
  for (const b of [parent.branch, branch]) {
    const pushed = await git(repo, [
      'push',
      '--porcelain',
      `--force-with-lease=refs/heads/${b}:${await lease(b)}`,
      'origin',
      `refs/heads/${b}:refs/heads/${b}`
    ])
    if (pushed.code !== 0) return { ok: false, message: `${b}: ${pushed.stderr || pushed.stdout}` }
  }
  return {
    ok: true,
    detail: `Origin's ${parent.branch} is back to before the merge, and ${branch} is on origin again. That PR stays merged: open a new one for ${branch} into ${parent.branch}, and retarget the PRs above it.`
  }
}

/** Take origin's copy of a branch that origin is only ahead of (a teammate's commit), by fast-forward. */
export async function takeOrigin(git: Git, repo: string, branch: string): Promise<FixResult> {
  const found = await freshEntry(git, repo, branch)
  if ('ok' in found) return found
  const failed = await fastForward(git, repo, found.entry)
  return failed ?? { ok: true, detail: `${branch} now matches origin. Restack to put the branches above on it, then Push.` }
}

/**
 * Fold a PR merged into its parent back in, after origin's parent lost the merge (pushed over): the
 * parent fast-forwards to the branch, here and on origin, and the branch leaves the stack. Only
 * when the PR says so, and only as a fast-forward of a parent that matches origin.
 */
export async function foldMerge(git: Git, repo: string, branch: string, prs: PrsView | null): Promise<FixResult> {
  const found = await freshEntry(git, repo, branch)
  if ('ok' in found) return found
  const { stack, entry } = found
  const pr = prs?.kind === 'ok' ? prs.byBranch[branch] : undefined
  if (!entry.parent || !foldable(entry, pr)) {
    return { ok: false, message: `${branch}'s PR wasn't merged into ${entry.parent ?? 'its parent'}, so there's nothing to fold back.` }
  }
  const parent = stack.entries.find((e) => e.branch === entry.parent)!
  const failed = await checkLeaving(git, repo, found, parent)
  if (failed) return failed
  if (parent.needsPush || !parent.onOrigin) {
    return { ok: false, message: `${parent.branch} differs from origin. Push it or take origin's first.` }
  }
  if (entry.originOnly.length) return { ok: false, message: `Origin's ${branch} has ${entry.originOnly.join(', ')}, which yours doesn't.` }
  const tip = await idOf(git, repo, `refs/heads/${branch}`)
  if ((await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${parent.branch}`, tip])).code !== 0) {
    return { ok: false, message: `${branch} isn't on ${parent.branch} any more. Restack first.` }
  }

  const originParent = (await git(repo, ['rev-parse', `refs/remotes/origin/${parent.branch}`])).stdout
  const pushed = await git(repo, [
    'push',
    '--porcelain',
    `--force-with-lease=refs/heads/${parent.branch}:${originParent}`,
    'origin',
    `${tip}:refs/heads/${parent.branch}`
  ])
  if (pushed.code !== 0) return { ok: false, message: `${parent.branch}: ${pushed.stderr || pushed.stdout}` }
  const problem = await moveBranches(git, repo, [{ branch: parent.branch, from: originParent, to: tip }])
  if (problem) return { ok: false, message: problem }
  const kept = await removeMerged(git, repo, found, parent)
  if (kept) return kept
  return { ok: true, detail: `${parent.branch} has ${branch} in it again, and ${branch} is gone. The branches above sit on ${parent.branch}.` }
}
