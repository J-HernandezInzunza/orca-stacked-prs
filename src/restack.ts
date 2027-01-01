// Restack: re-chain each branch of the stack onto the one below, with one `git rebase --update-refs`.
// Update from develop: fetch, drop branches already in the default branch, land the rest on it.
// Push: send the branches whose local tip differs from origin, each with a lease on the origin tip
// we last saw. Both refuse rather than guess; neither touches the default branch.
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseStackBranch, SET_BASE } from './names'
import type { PrInfo } from './pr-host'
import type { PrsView } from './protocol'
import { inRunFolder, quietly, whereRebasing } from './aside'
import { commitsOnlyIn, discoverStack, forkPoint, type Git, type KeyedStack, type StackEntry } from './stack'
import { foldable, parentLost } from './tree'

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
  /** A branch was checked out, or moved, while the stack was rebased in a folder of its own. */
  | 'changed'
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
  /** The rebase stopped on a conflict; it was aborted and the repo is as it was. */
  | {
      kind: 'conflict'
      detail: string
      /** The rebases to redo, in order (see RebaseStep), then back to `current`. */
      redo: { branches: string[]; steps: RebaseStep[]; /** Null when none of them is checked out. */ current: string | null }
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

/** Checks on the working tree itself; Update runs these before it fetches. */
export async function checkWorkingTree(git: Git, repo: string): Promise<Refused | null> {
  if (await rebaseInProgress(git, repo)) {
    return { kind: 'refused', reason: 'rebase-in-progress', detail: 'A rebase is already in progress here.' }
  }
  if ((await git(repo, ['status', '--porcelain'])).stdout) {
    return { kind: 'refused', reason: 'dirty', detail: 'Commit or stash your changes first.' }
  }
  return null
}

/** Checks on the branches about to move. */
function checkBranches(entries: StackEntry[], byBranch: Record<string, PrInfo> = {}): Refused | null {
  const elsewhere = entries.filter((e) => e.worktree)
  if (elsewhere.length) {
    // --update-refs silently skips these and leaves a duplicated copy of their commits (Decision 4).
    return {
      kind: 'refused',
      reason: 'other-worktree',
      detail: elsewhere.map((e) => `${e.branch} is checked out in ${e.worktree}`).join('; ')
    }
  }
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

/**
 * Runs `steps` in order, skipping a branch already on its target, and returns to `current`. A
 * conflict aborts that rebase and puts back every branch already moved, so the repo is as it was.
 */
async function rebaseSteps(
  git: Git,
  repo: string,
  steps: RebaseStep[],
  current: string,
  onProgress: OnProgress
): Promise<RestackResult> {
  const tip = async (branch: string) => (await git(repo, ['rev-parse', `refs/heads/${branch}`])).stdout
  const short = async (ref: string) => (await git(repo, ['rev-parse', '--short=7', ref])).stdout
  const before = new Map<string, string>()
  for (const step of steps) before.set(step.branch, await tip(step.branch))

  const moved: string[] = []
  for (const step of steps) {
    const target = ontoRef(step.onto)
    const onTarget = (await git(repo, ['merge-base', '--is-ancestor', target, `refs/heads/${step.branch}`])).code === 0
    if (onTarget) continue
    const from = await short(`refs/heads/${step.branch}`)
    onProgress({ branch: step.branch, phase: 'rebasing', from })
    const args = step.upstream ? ['--onto', target, step.upstream, step.branch] : [target, step.branch]
    const rebase = await git(repo, ['rebase', '-q', ...args])
    if (rebase.code !== 0) {
      await git(repo, ['rebase', '--abort'])
      await git(repo, ['checkout', '-q', current])
      for (const branch of moved) await git(repo, ['update-ref', `refs/heads/${branch}`, before.get(branch)!])
      // Moved first, then put back: every branch this run touched ends failed.
      for (const branch of [...moved, step.branch]) {
        onProgress({ branch, phase: 'failed', message: 'conflict; rebase aborted' })
      }
      return {
        kind: 'conflict',
        detail: rebase.stderr || rebase.stdout,
        redo: { branches: steps.map((s) => s.branch), steps, current }
      }
    }
    if ((await tip(step.branch)) !== before.get(step.branch)) {
      moved.push(step.branch)
      onProgress({ branch: step.branch, phase: 'rebased', from, to: await short(`refs/heads/${step.branch}`) })
    }
  }
  await git(repo, ['checkout', '-q', current])
  return { kind: 'done', moved }
}

/** With none of the stack checked out, one of its branches can still be in the middle of a rebase somewhere. */
async function midRebase(git: Git, repo: string, key: string): Promise<Refused | null> {
  const path = await whereRebasing(git, repo, key)
  return path ? { kind: 'refused', reason: 'rebase-in-progress', detail: `A rebase of ${key} is in progress in ${path}. Finish or abort it first.` } : null
}

/**
 * Runs `steps` in a folder of its own, for a stack with none of its branches checked out. Nothing here moves until every rebase
 * went well: then all its branches do, and one that was only on origin gets a local copy for Push to send.
 */
async function rebaseAside(git: Git, repo: string, steps: RebaseStep[], entries: StackEntry[], onProgress: OnProgress): Promise<RestackResult> {
  const halfway = await midRebase(git, repo, parseStackBranch(entries[0].branch)!.key)
  if (halfway) return halfway
  const quiet = quietly(git)
  const idOf = async (ref: string) => (await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).stdout
  const before = new Map<string, string>()
  for (const entry of entries) before.set(entry.branch, await idOf(refOf(entry)))
  const after = new Map<string, string>()

  const conflict = await inRunFolder(git, repo, before.get(steps[0].branch)!, async (folder): Promise<RestackResult | null> => {
    for (const { branch, onto, upstream } of steps) {
      const from = before.get(branch)!
      const target = after.get(onto) ?? before.get(onto) ?? (await idOf(ontoRef(onto)))
      if ((await git(repo, ['merge-base', '--is-ancestor', target, from])).code === 0) continue
      onProgress({ branch, phase: 'rebasing', from: from.slice(0, 7) })
      const rebase = await quiet(folder, ['rebase', '-q', ...(upstream ? ['--onto', target, upstream, from] : [target, from])])
      if (rebase.code !== 0) {
        for (const failed of [...after.keys(), branch]) onProgress({ branch: failed, phase: 'failed', message: 'conflict; rebase aborted' })
        return { kind: 'conflict', detail: rebase.stderr || rebase.stdout, redo: { branches: steps.map((s) => s.branch), steps, current: null } }
      }
      const to = (await git(folder, ['rev-parse', 'HEAD'])).stdout
      if (to === from) continue
      after.set(branch, to)
      onProgress({ branch, phase: 'rebased', from: from.slice(0, 7), to: to.slice(0, 7) })
    }
    return null
  })
  return conflict ?? (await moveBranches(git, repo, entries.filter((e) => after.has(e.branch)), before, after))
}

/** Moves branches that nobody has checked out, all or none, and only from where they were read. */
async function moveBranches(git: Git, repo: string, entries: StackEntry[], before: Map<string, string>, after: Map<string, string>): Promise<RestackResult> {
  const refuse = (detail: string): RestackResult => ({ kind: 'refused', reason: 'changed', detail: `${detail} Nothing was moved, so try again.` })
  const opened = (await git(repo, ['worktree', 'list', '--porcelain'])).stdout.split('\n')
  const nowOpen = entries.find(({ branch }) => opened.includes(`branch refs/heads/${branch}`))
  if (nowOpen) return refuse(`${nowOpen.branch} was checked out meanwhile.`)
  const moved: StackEntry[] = []
  for (const entry of entries) {
    const { branch, local } = entry
    // An empty one says it mustn't be there yet.
    const was = local ? before.get(branch)! : ''
    const done = await git(repo, ['update-ref', '-m', 'stacked-prs: rebase', `refs/heads/${branch}`, after.get(branch)!, was])
    if (done.code === 0) {
      moved.push(entry)
      continue
    }
    for (const { branch: back, local: wasLocal } of moved) {
      await git(repo, wasLocal ? ['update-ref', `refs/heads/${back}`, before.get(back)!, after.get(back)!] : ['update-ref', '-d', `refs/heads/${back}`, after.get(back)!])
    }
    return refuse(`${branch} changed meanwhile.`)
  }
  for (const { branch, local } of moved) if (!local) await git(repo, ['branch', '-q', `--set-upstream-to=origin/${branch}`, branch])
  return { kind: 'done', moved: moved.map((e) => e.branch) }
}

/** Copies here of the branches that are only on origin: `git rebase` moves a local one. */
export async function makeLocal(git: Git, repo: string, entries: StackEntry[]): Promise<void> {
  for (const { branch, local } of entries) if (!local) await git(repo, ['branch', '-q', '--track', branch, `origin/${branch}`])
}

/** In the folder the stack is checked out in, or else in one of its own. */
async function rebase(git: Git, repo: string, steps: RebaseStep[], entries: StackEntry[], current: string | null, onProgress: OnProgress): Promise<RestackResult> {
  if (current === null) return rebaseAside(git, repo, steps, entries, onProgress)
  await makeLocal(git, repo, entries)
  return rebaseSteps(git, repo, steps, current, onProgress)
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
  const { current } = stack
  // Merged branches are done; the lowest unmerged branch is the base.
  const entries = stack.entries.filter((e) => !e.inDefault)
  const byBranch = prs?.kind === 'ok' ? prs.byBranch : {}
  const dirty = current === null ? null : await checkWorkingTree(git, repo)
  if (dirty) return dirty
  if (!stack.defaultBranch) return NO_BASE
  const refused = checkBranches(entries, byBranch)
  if (refused) return refused
  if (entries.length < 2) return { kind: 'done', moved: [] }

  // The lowest branch stays where it is; Update from develop is what moves it.
  const upper = entries.slice(1)
  if (!upper.some((e) => (e.behind ?? 0) > 0)) return { kind: 'done', moved: [] }
  const defaultRef = stack.defaultBranch ? `refs/remotes/origin/${stack.defaultBranch}` : null
  const steps = await planSteps(git, repo, upper, null, defaultRef, null, entries[0])
  return rebase(git, repo, steps, entries, current, onProgress)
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
  const dirty = first.current === null ? null : await checkWorkingTree(git, repo)
  if (dirty) return dirty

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
  // With none of the stack checked out here, they only move branches, so what's in the folder doesn't matter.
  const { key } = parseStackBranch(branch)!
  const head = parseStackBranch((await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout)
  const dirty = head?.key === key ? await checkWorkingTree(git, repo) : await midRebase(git, repo, key)
  if (dirty) return { ok: false, message: dirty.detail }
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
  const elsewhere = [entry, parent].filter((e) => e.worktree)
  if (elsewhere.length) {
    return { ok: false as const, message: elsewhere.map((e) => `${e.branch} is checked out in ${e.worktree}`).join('; ') }
  }
  return { stack, entry, parent }
}

/** Moves local `branch` to origin's tip; only a fast-forward, so nothing local is lost. */
async function fastForward(git: Git, repo: string, branch: string, current: string | null): Promise<FixResult | null> {
  const local = `refs/heads/${branch}`
  const origin = `refs/remotes/origin/${branch}`
  if ((await git(repo, ['merge-base', '--is-ancestor', local, origin])).code !== 0) {
    return { ok: false, message: `${branch} has commits origin doesn't. Push or drop them first.` }
  }
  const moved =
    branch === current
      ? await git(repo, ['merge', '-q', '--ff-only', origin])
      : await git(repo, ['update-ref', local, origin, (await git(repo, ['rev-parse', local])).stdout])
  return moved.code === 0 ? null : { ok: false, message: moved.stderr || `couldn't move ${branch}` }
}

/**
 * Keep a PR merged into its parent: the parent takes origin's copy (with the merge) and the merged
 * branch leaves the stack, here and on origin. Its commits are all in the parent, so nothing is lost.
 */
export async function keepMerge(git: Git, repo: string, branch: string): Promise<FixResult> {
  const found = await mergedPair(git, repo, branch)
  if ('ok' in found) return found
  const { stack, entry, parent } = found
  const current = stack.current === entry.branch ? parent.branch : stack.current
  if (stack.current === entry.branch) await git(repo, ['checkout', '-q', parent.branch])
  const failed = await fastForward(git, repo, parent.branch, current)
  if (failed) {
    if (stack.current && current !== stack.current) await git(repo, ['checkout', '-q', stack.current])
    return failed
  }
  if (entry.onOrigin) {
    const seen = (await git(repo, ['rev-parse', `refs/remotes/origin/${branch}`])).stdout
    const deleted = await git(repo, ['push', '--porcelain', `--force-with-lease=refs/heads/${branch}:${seen}`, 'origin', `:refs/heads/${branch}`])
    if (deleted.code !== 0) return { ok: false, message: deleted.stderr || `couldn't delete ${branch} on origin` }
  }
  const dropped = await git(repo, ['branch', '-q', '-D', branch])
  if (dropped.code !== 0) return { ok: false, message: dropped.stderr || `couldn't delete ${branch}` }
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
  const { stack, entry } = found
  if (entry.worktree) return { ok: false, message: `${branch} is checked out in ${entry.worktree}` }
  const failed = await fastForward(git, repo, branch, stack.current)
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
  const elsewhere = [entry, parent].filter((e) => e.worktree)
  if (elsewhere.length) return { ok: false, message: elsewhere.map((e) => `${e.branch} is checked out in ${e.worktree}`).join('; ') }
  if (parent.needsPush || !parent.onOrigin) {
    return { ok: false, message: `${parent.branch} differs from origin. Push it or take origin's first.` }
  }
  if (entry.originOnly.length) return { ok: false, message: `Origin's ${branch} has ${entry.originOnly.join(', ')}, which yours doesn't.` }
  const branchRef = `refs/heads/${branch}`
  if ((await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${parent.branch}`, branchRef])).code !== 0) {
    return { ok: false, message: `${branch} isn't on ${parent.branch} any more. Restack first.` }
  }

  const originParent = (await git(repo, ['rev-parse', `refs/remotes/origin/${parent.branch}`])).stdout
  const pushed = await git(repo, [
    'push',
    '--porcelain',
    `--force-with-lease=refs/heads/${parent.branch}:${originParent}`,
    'origin',
    `${branchRef}:refs/heads/${parent.branch}`
  ])
  if (pushed.code !== 0) return { ok: false, message: `${parent.branch}: ${pushed.stderr || pushed.stdout}` }
  if (stack.current === branch) await git(repo, ['checkout', '-q', parent.branch])
  const moved =
    stack.current === branch
      ? await git(repo, ['merge', '-q', '--ff-only', branchRef])
      : await git(repo, ['update-ref', `refs/heads/${parent.branch}`, branchRef, originParent])
  if (moved.code !== 0) return { ok: false, message: moved.stderr || `couldn't move ${parent.branch}` }
  if (entry.onOrigin) {
    const seen = (await git(repo, ['rev-parse', `refs/remotes/origin/${branch}`])).stdout
    const deleted = await git(repo, ['push', '--porcelain', `--force-with-lease=refs/heads/${branch}:${seen}`, 'origin', `:refs/heads/${branch}`])
    if (deleted.code !== 0) return { ok: false, message: deleted.stderr || `couldn't delete ${branch} on origin` }
  }
  const dropped = await git(repo, ['branch', '-q', '-D', branch])
  if (dropped.code !== 0) return { ok: false, message: dropped.stderr || `couldn't delete ${branch}` }
  return { ok: true, detail: `${parent.branch} has ${branch} in it again, and ${branch} is gone. The branches above sit on ${parent.branch}.` }
}
