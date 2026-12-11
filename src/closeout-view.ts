// How the close-out review reads: when Close out is offered, and each row of each step as one mark
// (waiting, running, done, failed, kept) with a line under its name and, when it stays, the reason.
import type { Tone } from 'orca'
import type { BranchPlan, CopyPlan, CloseOutPlan, HoldReason, KeepReason, ReleasePlan, WorkspacePlan } from './closeout'
import { DECLINED_WORD } from './pr-host'
import type { CheckStep, PrsView, StackStatus } from './protocol'
import type { StackEntry } from './stack'

type Plan = Extract<CloseOutPlan, { kind: 'plan' }>

/**
 * Close out takes Restack and Push's place once every branch here has a merged or declined PR. Only
 * this repo's PRs are known here; the check reads every repo before anything runs.
 */
export function closable(entries: StackEntry[], prs: PrsView | null): boolean {
  if (prs?.kind !== 'ok' || entries.length === 0) return false
  return entries.every((e) => {
    const pr = prs.byBranch[e.branch]
    return !!pr && pr.state !== 'OPEN'
  })
}

/**
 * Why Close out waits on a stack in several repos: each other repo whose PRs aren't all merged or
 * declined, with what's left there; null when there's nothing to wait for. `closable` covers the repo
 * on screen, and Close out covers every repo, so it's offered only once both are done.
 */
export function closeOutWait(repo: string, repos: string[], status: StackStatus | undefined): string | null {
  if (repos.length < 2) return null
  if (!status) return "Checking the other repos' PRs…"
  const waits = status.repos
    .filter((r) => r.repo !== repo)
    .flatMap((r) => {
      if (r.kind === 'unavailable') return [`Waits for ${r.repo}: its PRs couldn't be read.`]
      const left: string[] = []
      if (r.open) left.push(r.open === 1 ? '1 open PR' : `${r.open} open PRs`)
      if (r.none) left.push(r.none === 1 ? '1 branch without a PR' : `${r.none} branches without PRs`)
      return left.length ? [`Waits for ${r.repo}: ${left.join(', ')}.`] : []
    })
  return waits.length ? waits.join(' ') : null
}

const HOLD_TEXT: Record<HoldReason, string> = {
  uncommitted: 'checked out with uncommitted changes; commit or stash them, then check again',
  'outside-orca': "checked out in a worktree Orca doesn't list",
  'no-default': 'checked out, and origin has no develop, main or master to move it to'
}

const KEEP_TEXT: Record<KeepReason, string> = {
  ...HOLD_TEXT,
  'not-in-pr': "has commits the PR didn't merge",
  'not-on-origin': "has commits that aren't on origin"
}

/** Why a copy is kept, with how many commits when it's kept for commits found nowhere else and git counted them. */
function keepText(copy: Extract<CopyPlan, { action: 'keep' }>): string {
  if ((copy.reason !== 'not-in-pr' && copy.reason !== 'not-on-origin') || copy.commits === undefined) return KEEP_TEXT[copy.reason]
  const commits = `${copy.commits} ${copy.commits === 1 ? 'commit' : 'commits'}`
  return copy.reason === 'not-in-pr' ? `has ${commits} the PR didn't merge` : `has ${commits} that ${copy.commits === 1 ? "isn't" : "aren't"} on origin`
}

/**
 * Delete anyway, for a local copy kept for commits the PR didn't merge, once Close out has run and while
 * the copy is still there: the button's tooltip, or null when there's no button. Never origin's copy.
 */
export function anyway(b: BranchPlan, run: CloseOutRun | null): string | null {
  const copy = b.local
  if (copy.action !== 'keep' || (copy.reason !== 'not-in-pr' && copy.reason !== 'not-on-origin') || run?.status !== 'done') return null
  if (run.copies[copyKey(b, 'local')] === 'done') return null
  const count = copy.commits === undefined ? 'Some commits' : `${copy.commits} ${copy.commits === 1 ? 'commit' : 'commits'}`
  const where = copy.reason === 'not-in-pr' ? "aren't in the default branch" : "aren't on origin"
  return `${count} on ${b.branch} ${where}. Deleting the local branch drops them; it prints a restore command, and git keeps them for about two weeks.`
}

/** A declined branch's opt-in, by repo and branch. */
export const optKey = (b: Pick<BranchPlan, 'repo' | 'branch'>) => `${b.repo}:${b.branch}`
/** One copy of a branch while Close out runs. */
export const copyKey = (b: Pick<BranchPlan, 'repo' | 'branch'>, side: 'local' | 'origin') => `${b.repo}:${b.branch}:${side}`
/** A checkout while Close out runs, by repo and folder. */
export const releaseKey = (r: Pick<ReleasePlan, 'repo' | 'path'>) => `${r.repo}:${r.path}`

/** Whether this checkout is removed rather than moved: a workspace that would move, when the person ticked removing them. */
export const removes = (r: ReleasePlan, remove: boolean) => remove && r.action === 'release' && !r.main

/** Whether Close out deletes this copy: planned, or declined and ticked. */
export const willDelete = (copy: CopyPlan, optedIn: boolean) => copy.action === 'delete' || (copy.action === 'opt-in' && optedIn)

/** Where one row stands while Close out runs: on its way, done, or failed with why. */
export type RowRun = 'running' | 'done' | { failed: string }

/** Close out's three steps: mark workspaces Completed, move checkouts off their branches, clean up branches. */
export type StepNumber = 1 | 2 | 3
export const STEPS: StepNumber[] = [1, 2, 3]

/**
 * Close out running: step 1 by workspace path, step 2 by checkout (`releaseKey`), step 3 by copy of a
 * branch (`copyKey`); the steps folded once they finished; the checkouts it removed rather than moved
 * (`releaseKey`); and the command that restores each deleted copy. `stopped` when a row failed, which
 * stops the run there.
 */
export type CloseOutRun = {
  status: 'running' | 'done' | 'stopped'
  workspaces: Record<string, RowRun>
  releases: Record<string, RowRun>
  copies: Record<string, RowRun>
  folded: StepNumber[]
  removed: string[]
  restores: { repo: string; command: string }[]
}

/**
 * A row's mark: `waiting` to run, `running`, `done`, `failed` (stopped the run), `kept` (the plan keeps
 * something, with why), or `skipped` (nothing to do by design).
 */
export type RowMark = 'waiting' | 'running' | 'done' | 'failed' | 'kept' | 'skipped'

/**
 * One row of the review and the run: its mark, the line under its name, a note when something stays or
 * failed, and whether it acts at all (`acts`) and has finished (`finished`), for the step's count.
 */
export type RowView = { mark: RowMark; detail: string; note: string | null; acts: boolean; finished: boolean }

const marked = (run: RowRun | undefined): RowMark =>
  run === undefined ? 'waiting' : run === 'running' ? 'running' : run === 'done' ? 'done' : 'failed'
const failure = (run: RowRun | undefined) => (typeof run === 'object' ? run.failed : null)

/** A workspace in step 1. */
export function workspaceRow(w: WorkspacePlan, run?: RowRun): RowView {
  if (w.action === 'skip') return { mark: 'skipped', detail: `${w.repo} main folder: not marked Completed`, note: null, acts: false, finished: true }
  const note = failure(run) ?? (w.dirty ? 'has uncommitted changes; they stay where they are' : null)
  return { mark: marked(run), detail: w.repo, note, acts: true, finished: run === 'done' }
}

/** A checkout's name in step 2: the main folder by its repo, a workspace by its folder's name. */
export const releaseName = (r: ReleasePlan) => (r.main ? `${r.repo} main folder` : (r.path.split('/').filter(Boolean).pop() ?? r.path))

/** A checkout in step 2: where it moves, that it's removed, or why it keeps its branch. */
export function releaseRow(r: ReleasePlan, run?: RowRun, remove = false): RowView {
  if (r.action === 'keep') return { mark: 'kept', detail: `stays on ${r.branch}`, note: HOLD_TEXT[r.reason], acts: false, finished: true }
  const detail = removes(r, remove) ? `${r.branch}: removed after its archive script` : `${r.branch} → ${r.to}`
  return { mark: marked(run), detail, note: failure(run), acts: true, finished: run === 'done' }
}

/** What one copy says in a branch's line, or null when there's nothing to say (no local copy). */
function copyWord(copy: CopyPlan, side: 'local' | 'origin', run: RowRun | undefined, optedIn: boolean): string | null {
  // Deleted by an earlier try reads as gone once re-checked: still say deleted.
  if (run === 'done') return `${side} deleted`
  if (run === 'running') return `${side} deleting…`
  if (run) return `${side} kept`
  if (copy.action === 'gone') return side === 'origin' ? 'origin already closed' : null
  if (copy.action === 'skip') return null
  if (willDelete(copy, optedIn)) return `${side} to delete`
  return `${side} kept`
}

/** A branch in step 3: both copies on one line, and one mark for the row. */
export function branchRow(b: BranchPlan, copies: Partial<Record<'local' | 'origin', RowRun>>, optedIn: boolean): RowView {
  const sides = ['local', 'origin'] as const
  const detail = sides.map((side) => copyWord(b[side], side, copies[side], optedIn)).filter((w) => w !== null).join(' · ')
  const acting = sides.filter((side) => willDelete(b[side], optedIn) || copies[side] !== undefined)
  const keeps = sides.filter((side) => !acting.includes(side) && (b[side].action === 'keep' || b[side].action === 'opt-in'))
  const runs = acting.map((side) => copies[side])
  const failed = runs.map(failure).find((f) => f !== null) ?? null
  const keepNote = keeps.map((side) => {
    const copy = b[side]
    if (copy.action === 'keep') return keepText(copy)
    return b.pr ? `PR #${b.pr.id} ${DECLINED_WORD[b.pr.host]}: its work isn't merged anywhere` : "its work isn't merged anywhere"
  })[0] ?? null
  const finished = runs.every((r) => r === 'done')
  let mark: RowMark
  if (failed) mark = 'failed'
  else if (runs.some((r) => r === 'running')) mark = 'running'
  else if (finished) mark = keeps.length ? 'kept' : 'done'
  else mark = 'waiting'
  return { mark, detail, note: failed ?? keepNote, acts: acting.length > 0, finished }
}

/** A step's count while Close out runs: how many of the rows that act have finished. */
export function stepCount(rows: RowView[]): { done: number; total: number } {
  const acting = rows.filter((r) => r.acts)
  return { done: acting.filter((r) => r.finished).length, total: acting.length }
}

/**
 * Whether a step shows as one line: it has no rows, or it finished and the run folded it. A step with a
 * failed or kept row stays open, so its reason (or its Delete anyway) stays in view. Once the person
 * opens or folds a step, that wins.
 */
export function stepFolded(rows: RowView[], foldedByRun: boolean, opened: boolean | undefined): boolean {
  if (opened !== undefined) return !opened
  const hasReason = rows.some((r) => r.mark === 'failed' || r.mark === 'kept')
  if (hasReason) return false
  return rows.length === 0 || foldedByRun
}

/** A folded step's line: how many rows finished (`2 moved`), how many it kept, or that it had nothing to do. */
export function stepResult(rows: RowView[], finishedWord: string): string {
  const { done, total } = stepCount(rows)
  const kept = rows.filter((r) => r.mark === 'kept').length
  const parts: string[] = []
  if (total > 0) parts.push(`${done} ${finishedWord}`)
  if (kept > 0) parts.push(`${kept} kept`)
  if (parts.length === 0) return 'nothing to do'
  return parts.join(', ')
}

/** A branch keeps a copy when the plan keeps it, or its PR was declined and deleting it wasn't ticked. */
function keepsACopy(b: BranchPlan, optedIn: boolean, copies: Record<string, RowRun>): boolean {
  return (['local', 'origin'] as const).some((side) => {
    const copy = b[side]
    // A kept copy deleted anyway after the run is gone.
    if (copies[copyKey(b, side)] === 'done') return false
    return copy.action === 'keep' || (copy.action === 'opt-in' && !optedIn)
  })
}

export function keptBranches(plan: Plan, optIn: Record<string, boolean>, copies: Record<string, RowRun> = {}): number {
  return plan.branches.filter((b) => keepsACopy(b, !!optIn[optKey(b)], copies)).length
}

/** Whether a step keeps a checkout or a branch, so it stays open once it finishes (see `stepFolded`). */
export function stepKeeps(plan: Plan, step: StepNumber, optIn: Record<string, boolean>): boolean {
  if (step === 2) return plan.releases.some((r) => r.action === 'keep')
  if (step === 3) return keptBranches(plan, optIn) > 0
  return false
}

/** Nothing of the stack is left: the run finished and kept no branch, so Back has no stack to go back to. */
export function closedOutCompletely(plan: Plan, run: CloseOutRun | null, optIn: Record<string, boolean>): boolean {
  return run?.status === 'done' && keptBranches(plan, optIn, run.copies) === 0
}

/** What each step did or will do, for one sentence, leaving out what's zero. */
type StepCounts = { workspaces: number; removals: number; checkouts: number; local: number; origin: number }

function branchesPhrase({ local, origin }: StepCounts): string | null {
  const noun = (n: number) => (n === 1 ? 'branch' : 'branches')
  if (local > 0 && origin > 0) return `${local} local and ${origin} origin ${noun(origin)}`
  if (local > 0) return `${local} local ${noun(local)}`
  if (origin > 0) return `${origin} origin ${noun(origin)}`
  return null
}

/** `a`, `a, then b`, `a, b, then c`: the order the steps run in. */
function inOrder(parts: string[]): string {
  if (parts.length <= 1) return parts.join('')
  const head = parts.slice(0, -1).join(', ')
  return `${head}, then ${parts[parts.length - 1]}`
}

const offBranch = (n: number) => (n === 1 ? 'its branch' : 'their branches')

/** The review's one-line summary: what each step will do, and how many branches keep a copy. */
export function summary(plan: Plan, optIn: Record<string, boolean> = {}, remove = false): { text: string; tone: Tone } {
  const moving = plan.releases.filter((r) => r.action === 'release')
  const removals = moving.filter((r) => removes(r, remove)).length
  const counts: StepCounts = {
    workspaces: plan.workspaces.filter((w) => w.action === 'complete').length,
    removals,
    checkouts: moving.length - removals,
    local: plan.branches.filter((b) => willDelete(b.local, !!optIn[optKey(b)])).length,
    origin: plan.branches.filter((b) => willDelete(b.origin, !!optIn[optKey(b)])).length
  }
  const parts: string[] = []
  if (counts.workspaces) parts.push(`${count(counts.workspaces, 'workspace')} to mark Completed`)
  if (counts.removals) parts.push(`${count(counts.removals, 'workspace')} to remove`)
  if (counts.checkouts) parts.push(`${count(counts.checkouts, 'checkout')} to move off ${offBranch(counts.checkouts)}`)
  const branches = branchesPhrase(counts)
  if (branches) parts.push(`${branches} to delete`)

  const repos = new Set(plan.branches.map((b) => b.repo)).size
  const kept = keptBranches(plan, optIn)
  let text = `Across ${count(repos, 'repo')}: ${parts.length ? inOrder(parts) : 'nothing to do'}.`
  if (kept) text += ` ${count(kept, 'branch', 'branches')} ${kept === 1 ? 'keeps' : 'keep'} a copy; each says why.`
  if (plan.mode === 'forget') text += " Origin and its PRs aren't touched."
  const tone: Tone = kept ? 'warning' : 'neutral'
  return { text, tone }
}

/** What a finished run did, in one sentence, and how many branches keep a copy. */
export function doneSummary(plan: Plan, run: CloseOutRun, optIn: Record<string, boolean>): string {
  const finished = (rows: Record<string, RowRun>) => Object.values(rows).filter((r) => r === 'done').length
  const deleted = (side: 'local' | 'origin') => plan.branches.filter((b) => run.copies[copyKey(b, side)] === 'done').length
  const removals = run.removed.filter((key) => run.releases[key] === 'done').length
  const counts: StepCounts = {
    workspaces: finished(run.workspaces),
    removals,
    checkouts: finished(run.releases) - removals,
    local: deleted('local'),
    origin: deleted('origin')
  }
  const parts: string[] = []
  if (counts.workspaces) parts.push(`${count(counts.workspaces, 'workspace')} marked Completed`)
  if (counts.removals) parts.push(`${count(counts.removals, 'workspace')} removed`)
  if (counts.checkouts) parts.push(`${count(counts.checkouts, 'checkout')} moved off ${offBranch(counts.checkouts)}`)
  const branches = branchesPhrase(counts)
  if (branches) parts.push(`${branches} deleted`)

  const done = parts.length ? parts.join(', ') : 'Nothing needed changing'
  let text = `${done.charAt(0).toUpperCase()}${done.slice(1)}.`
  const kept = keptBranches(plan, optIn, run.copies)
  if (kept) text += ` ${count(kept, 'branch', 'branches')} ${kept === 1 ? 'keeps' : 'keep'} a copy; each says why below.`
  return text
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * The check's list as it plays: the first `settled` steps as they ended, the next spinning when
 * `spinning`, the rest still waiting. Each step spins a moment even when the worker answered at once.
 */
export function playback(steps: CheckStep[], settled: number, spinning: boolean): CheckStep[] {
  return steps.map((step, i) => {
    if (i < settled) return step
    const state = i === settled && spinning ? 'running' : 'waiting'
    return { id: step.id, label: step.label, state }
  })
}

/** The check's steps with `step` in place: a known step updates where it is, a new one goes last. */
export function upsertStep(steps: CheckStep[], step: CheckStep): CheckStep[] {
  const known = steps.some((s) => s.id === step.id)
  if (!known) return [...steps, step]
  return steps.map((s) => (s.id === step.id ? step : s))
}
