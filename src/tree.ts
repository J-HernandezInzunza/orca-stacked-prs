// The stack as one card per branch: the top of the stack first, down to the default branch. Every
// state is a colored badge (review rule #2) and a card's border takes its worst one. The detail
// line carries what moved during an action, ahead counts and the PR's details.
import type { IconName, Tone } from 'orca'
import { DECLINED_WORD, type PrInfo } from './pr-host'
import type { PrsView } from './protocol'
import type { ProgressEvent } from './restack'
import type { KeyedStack, StackEntry } from './stack'

export type Progress = ProgressEvent
/**
 * A colored pill; `href` makes it open that page (the PR's pill opens the PR, CI's the build), and
 * `icon` replaces its ↗ (CI's says its state, since an outline button doesn't show its tone).
 */
export type Badge = { text: string; tone: Tone; href?: string; tooltip?: string; icon?: IconName }
export type StackRowView = {
  key: string
  label: string
  current: boolean
  /** Its state, after its name. */
  badges: Badge[]
  /** The PR's pill, top right; null without one. */
  pr: Badge | null
  /** The PR's CI, under its pill; null without checks. */
  ci: Badge | null
  detail: string
  /** The worst badge's tone, for the border; null for the default branch and merged branches. */
  tone: Tone | null
  /** Merged into the default branch: drawn muted, kept for reference. */
  faded: boolean
  /** Claude Code is resolving a conflict on this branch. */
  resolving: boolean
  /** The default branch's row (it carries Update from <default>). */
  isDefault: boolean
  /** The open PR targets the wrong branch: where Retarget points it. */
  retargetTo: string | null
}

/**
 * The parent is unknown: nothing ties the branch to one below, or it skips a gap but its open PR
 * targets another branch (most likely the gap's, squash-merged and deleted). A branch already in the
 * default branch is done, so its parent doesn't matter.
 */
export function parentLost(entry: StackEntry, pr?: { state: string; destination: string }): boolean {
  if (entry.inDefault) return false
  if (entry.parentReason === 'missing') return true
  if (!entry.skipped || pr?.state !== 'OPEN' || pr.destination === entry.parent) return false
  // Across a gap whose lower branch merged, the PR may still target that branch: Retarget fixes it.
  return entry.parentReason === 'skipped' || pr.destination !== mergedBelow(entry)
}

/** With `merged-previous`, the branch below that merged (across the gap, when there is one). */
function mergedBelow(entry: StackEntry): string {
  const key = entry.branch.slice(0, entry.branch.lastIndexOf('_'))
  return `${key}_${entry.position - (entry.skipped?.length ?? 0) - 1}`
}

/**
 * Its PR merged into its parent branch, but origin's parent doesn't have it (the merge was pushed
 * over): Fold puts it back by fast-forwarding the parent.
 */
export function foldable(entry: StackEntry, pr?: { state: string; destination: string }): boolean {
  return (
    pr?.state === 'MERGED' &&
    entry.parentReason === 'previous' &&
    pr.destination === entry.parent &&
    !entry.inDefault &&
    !entry.mergedInto
  )
}

/** A repo's tab on a stack in several repos: the branch numbers it holds, and whether one needs you. */
export type RepoTab = { range: string; attention: boolean }

/**
 * `_2–_5` for a repo holding `_2` to `_5`. Attention is what its cards would badge in warning: a branch
 * behind its parent, or not pushed or needing a push, leaving out branches already merged.
 */
export function repoTab(entries: StackEntry[]): RepoTab {
  const positions = entries.map((e) => e.position).sort((a, b) => a - b)
  const first = positions[0]
  const last = positions[positions.length - 1]
  const range = first === last ? `_${first}` : `_${first}–_${last}`
  const attention = entries.some((e) => {
    if (e.inDefault) return false
    const behind = (e.behind ?? 0) > 0
    const unpushed = !e.mergedInto && (!e.onOrigin || e.needsPush)
    return behind || unpushed
  })
  return { range, attention }
}

/**
 * An open PR whose target isn't the branch's parent (a known parent only). Not while the parent is
 * merged into its own parent, or its PR was: how that's settled decides where the PR should point.
 */
export function wrongTarget(entry: StackEntry, entries: StackEntry[], byBranch: Record<string, PrInfo>): boolean {
  const pr = byBranch[entry.branch]
  if (parentLost(entry, pr) || !pr || pr.state !== 'OPEN' || entry.parent === null) return false
  const parent = entries.find((e) => e.branch === entry.parent)
  if (parent && (parent.mergedInto || foldable(parent, byBranch[parent.branch]))) return false
  return pr.destination !== entry.parent
}

const SEVERITY: Record<Tone, number> = { neutral: 0, success: 1, accent: 2, warning: 3, danger: 4 }

const PROGRESS_BADGE: Record<Progress['phase'], Badge> = {
  rebasing: { text: 'rebasing…', tone: 'accent' },
  rebased: { text: 'rebased', tone: 'success' },
  pushing: { text: 'pushing…', tone: 'accent' },
  pushed: { text: 'pushed', tone: 'success' },
  failed: { text: 'failed', tone: 'danger' },
  resolving: { text: 'Claude Code resolving…', tone: 'accent' }
}

function prBadge(pr: PrInfo): Badge {
  const link = { href: pr.url, tooltip: `Open in ${pr.host}` }
  if (pr.state === 'OPEN') return { text: `PR #${pr.id} ${pr.draft ? 'draft' : 'open'}`, tone: 'neutral', ...link }
  if (pr.state === 'MERGED') return { text: `PR #${pr.id} merged`, tone: 'success', ...link }
  return { text: `PR #${pr.id} ${DECLINED_WORD[pr.host]}`, tone: 'neutral', ...link }
}

const CI_BADGE: Partial<Record<NonNullable<PrInfo['ci']>['rollup'], Badge>> = {
  FAILED: { text: 'CI failed', tone: 'danger', icon: 'error' },
  INPROGRESS: { text: 'CI running', tone: 'accent', icon: 'refresh' },
  SUCCESSFUL: { text: 'CI passed', tone: 'success', icon: 'check' },
  UNKNOWN: { text: 'CI unknown', tone: 'neutral', icon: 'info' }
}

function ciBadge(ci: PrInfo['ci']): Badge | null {
  const badge = ci ? CI_BADGE[ci.rollup] : undefined
  if (!ci || !badge) return null
  return ci.url ? { ...badge, href: ci.url, tooltip: 'Open the CI build' } : badge
}

function progressDetail(p: Progress): string | null {
  const move = p.from && p.to ? `${p.from} → ${p.to}` : p.to ? `(new) → ${p.to}` : null
  if (p.phase === 'failed') return p.message ?? 'unknown error'
  if (!move) return null
  return p.phase === 'pushing' || p.phase === 'pushed' ? `origin ${move}` : move
}

function entryRow(
  entry: StackEntry,
  entries: StackEntry[],
  current: string | null,
  defaultBranch: string | null,
  prs: PrsView | null,
  progress: Progress | undefined
): StackRowView {
  const pr = prs?.kind === 'ok' ? prs.byBranch[entry.branch] : undefined
  if (entry.merged && !progress) {
    // Done: one green badge, the rest muted, nothing to act on.
    return {
      key: entry.branch,
      label: entry.branch,
      current: entry.branch === current,
      badges: [{ text: 'merged', tone: 'success' }],
      pr: null,
      ci: null,
      detail: pr ? `PR #${pr.id} ${pr.state.toLowerCase()}` : '',
      tone: null,
      faded: true,
      resolving: false,
      isDefault: false,
      retargetTo: null
    }
  }
  const badges: Badge[] = []
  const detail: string[] = []
  if (progress) {
    badges.push(PROGRESS_BADGE[progress.phase])
    const moved = progressDetail(progress)
    if (moved) detail.push(moved)
  }

  const lost = parentLost(entry, pr)
  if (lost) badges.push({ text: 'parent missing', tone: 'danger' })
  if (lost && entry.skipped) detail.push(`PR targets ${pr!.destination}, which is gone`)
  if (entry.mergedInto) badges.push({ text: `merged into ${entry.mergedInto}`, tone: 'warning' })
  if (foldable(entry, pr)) badges.push({ text: `PR merged, not in ${entry.parent}`, tone: 'warning' })
  if (entry.worktree) badges.push({ text: 'other worktree', tone: 'warning' })
  // A live step replaces the state it's resolving.
  const rebasing = progress?.phase === 'rebasing' || progress?.phase === 'rebased' || progress?.phase === 'resolving'
  const pushing = progress?.phase === 'pushing' || progress?.phase === 'pushed'
  // A merged branch is done: develop moving past it is not a problem.
  if (entry.behind && !rebasing && !entry.inDefault) badges.push({ text: `${entry.behind} behind`, tone: 'warning' })
  // A branch already in develop has nothing left to push, even once origin deletes it, and one merged
  // into its parent is in origin's copy of it.
  if (!pushing && !entry.inDefault && !entry.mergedInto) {
    if (!entry.onOrigin) badges.push({ text: 'not pushed', tone: 'warning' })
    else if (entry.originOnly.length) badges.push({ text: `${entry.originOnly.length} only on origin`, tone: 'warning' })
    else if (entry.needsPush) badges.push({ text: 'needs push', tone: 'warning' })
  }
  if (entry.originOnly.length && !entry.mergedInto) detail.push(`origin has ${entry.originOnly.join(', ')}`)

  // A lost parent isn't a wrong target: Retarget would point the PR at a guess.
  const mistargeted = wrongTarget(entry, entries, prs?.kind === 'ok' ? prs.byBranch : {})
  if (mistargeted && pr) {
    badges.push({ text: 'wrong target', tone: 'warning' })
    detail.push(`PR targets ${pr.destination}, should be ${entry.parent}`)
  }
  if (entry.inDefault && !progress) badges.push({ text: `in ${defaultBranch}`, tone: 'success' })
  // "In sync" only when nothing is wrong and nothing is running on this branch, and not before the PRs
  // land: they can still find it off target or merged (git's problems above show at once, PRs only add).
  if (!progress && badges.length === 0 && prs !== null) badges.push({ text: 'in sync', tone: 'success' })
  const ci = pr ? ciBadge(pr.ci) : null
  const prPill = pr ? prBadge(pr) : null

  if (entry.parentReason === 'merged-previous') detail.push(`${mergedBelow(entry)} merged into ${entry.parent}`)
  if (entry.parentReason === 'skipped' && !lost) detail.push(`skips ${entry.skipped?.join(', ')} (no branch here)`)
  if (entry.ahead !== null) detail.push(`${entry.ahead} ahead`)
  if (prs?.kind === 'ok' && !pr) detail.push('no PR')

  const pills = [...badges, ...(prPill ? [prPill] : []), ...(ci ? [ci] : [])]
  const worst = pills.reduce<Tone>((w, b) => (SEVERITY[b.tone] > SEVERITY[w] ? b.tone : w), 'neutral')
  return {
    key: entry.branch,
    label: entry.branch,
    current: entry.branch === current,
    badges,
    pr: prPill,
    ci,
    detail: detail.join(' · '),
    tone: worst,
    faded: false,
    resolving: progress?.phase === 'resolving',
    isDefault: false,
    retargetTo: mistargeted ? entry.parent : null
  }
}

export function buildRows(
  stack: KeyedStack,
  prs: PrsView | null,
  progress: Record<string, Progress>
): StackRowView[] {
  // Built bottom up, each branch after its parent, then turned over: the top of the stack first.
  const byBranch = prs?.kind === 'ok' ? prs.byBranch : {}
  const lost = (e: StackEntry) => parentLost(e, byBranch[e.branch])
  const rows: StackRowView[] = []
  const walk = (entry: StackEntry) => {
    rows.push(entryRow(entry, stack.entries, stack.current, stack.defaultBranch, prs, progress[entry.branch]))
    for (const child of stack.entries.filter((e) => !lost(e) && e.parent === entry.branch)) {
      walk(child)
    }
  }
  const onDefault = stack.entries.filter(
    (e) => !lost(e) && stack.defaultBranch !== null && e.parent === stack.defaultBranch
  )
  if (stack.defaultBranch !== null && onDefault.length) {
    rows.push({
      key: `default:${stack.defaultBranch}`,
      label: stack.defaultBranch,
      current: false,
      // Marked by its role, not a status color: blue already means "working".
      badges: [{ text: 'base', tone: 'neutral' }],
      pr: null,
      ci: null,
      detail: 'default branch',
      tone: null,
      faded: false,
      resolving: false,
      isDefault: true,
      retargetTo: null
    })
    for (const e of onDefault) walk(e)
  }
  for (const orphan of stack.entries.filter(lost)) walk(orphan)
  return rows.reverse()
}
