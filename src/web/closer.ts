// Closes a stack out: checks what would happen, then does it one thing at a time, so each shows where it stands. The worker
// checks every step again before it deletes anything. No DOM; every change goes out through `show`.
import type { CliResult } from '../orca-cli'
import { restoreCommand, type DeleteResult } from '../cleanup'
import type { CloseOutPlan } from '../closeout'
import { anyway, closedOutCompletely, copyKey, optKey, releaseKey, removes, willDelete, type CloseOutRun, type RowRun } from '../closeout-view'
import type { CheckStep, CloseOutCheck, CloseOutView, DeleteCopy } from '../protocol'
import { canDeleteAnyway, whyNot } from './closing-page'
import type { ClosingStep, Result, Step } from './result'

export type Plan = Extract<CloseOutPlan, { kind: 'plan' }>
export type Closing = {
  key: string
  repo: string
  /** Forget: takes a stack that isn't yours off this machine, and never touches origin. */
  mode?: 'forget'
  /** What the check is doing now, in the worker's words. */
  doing: string | null
  /** When the check on its way began, or null. */
  since: number | null
  /** The last check: the plan, or why there's none. Null until the first one is in. */
  check: CloseOutCheck | null
  /** Why the check itself failed. */
  problem: string | null
  run: CloseOutRun | null
  /** Declined branches to delete anyway (`optKey`). */
  optIn: Record<string, boolean>
  /** Remove the workspaces instead of moving them off their branches. */
  remove: boolean
  result: Result | null
}

export type CloserDeps = {
  check(input: { key: string; mode?: 'forget' }): Promise<CloseOutCheck>
  complete(input: { key: string; path: string }): Promise<CliResult>
  release(input: { key: string; repo: string; path: string; how: 'detach' | 'remove'; mode?: 'forget' }): Promise<CliResult>
  remove(copy: DeleteCopy): Promise<DeleteResult>
  /** Stops reading the stack while its branches go; what it returns reads it again. */
  hold(): () => Promise<void>
  /** Nothing of the stack is left, so neither is what was said about whose it is. */
  forgetClaim(key: string): void
  /** Keeps a run where a reopened panel finds it: how to put a branch back may be nowhere else. Null once it was left. */
  remember(closing: Closing | null): void
  show(): void
}

/** How long each row shows as running, so a quick one isn't a blink. */
export const closingPace = { leastMs: 250 }

type Outcome = CliResult | DeleteResult
/** One row of the run: where its state is kept, and what does it. */
type Task = { rows: Record<string, RowRun>; key: string; repo: string; what: string; work(): Promise<Outcome> }

export function createCloser(deps: CloserDeps) {
  let closing: Closing | null = null
  /** Bumped by each check, so an answer for a page that's gone is dropped. */
  let latest = 0

  function change(changes: Partial<Closing>): void {
    if (!closing) return
    closing = { ...closing, ...changes }
    if (closing.run) deps.remember(closing)
    deps.show()
  }

  const isRunning = () => closing?.run?.status === 'running'
  /** Nothing has run yet, or it stopped on the way. */
  const isUnfinished = () => !!closing && (!closing.run || closing.run.status === 'stopped')
  const planOf = (now: Closing | null): Plan | null => (now?.check?.view.kind === 'plan' ? now.check.view : null)

  /** Changes nothing in git. Returns whether there's a plan now. Once something was done, what it did stays on screen. */
  async function check(): Promise<boolean> {
    if (!closing) return false
    const mine = ++latest
    change({ since: Date.now(), doing: null, problem: null, result: null })
    try {
      const answer = await deps.check({ key: closing.key, ...modeOf(closing) })
      if (mine !== latest) return false
      const reason = whyNot(answer.view)
      if (closing.run && reason) change({ since: null, doing: null, result: halted(reason.title, reason.text) })
      else change({ check: { ...answer, view: withDone(closing, answer.view) }, since: null, doing: null, remove: closing.remove && answer.cli })
      return !reason
    } catch (error) {
      if (mine !== latest) return false
      if (closing.run) change({ since: null, doing: null, result: halted("Couldn't check the stack", message(error)) })
      else change({ problem: message(error), since: null, doing: null })
      return false
    }
  }

  function tasksOf(plan: Plan, { run, optIn, remove, mode }: Closing & { run: CloseOutRun }): Task[] {
    const { key } = plan
    const as = modeOf({ mode })
    return [
      ...plan.workspaces
        .filter((workspace) => workspace.action === 'complete')
        .map(({ path, repo, branch }) => ({ rows: run.workspaces, key: path, repo, what: `${branch} couldn't be marked Completed`, work: () => deps.complete({ key, path }) })),
      ...plan.releases
        .filter((release) => release.action === 'release')
        .map((release) => {
          const { repo, path, branch } = release
          const isRemoved = removes(release, remove)
          const work = async () => {
            const result = await deps.release({ key, repo, path, how: isRemoved ? 'remove' : 'detach', ...as })
            if (result.ok && isRemoved) run.removed.push(releaseKey(release))
            return result
          }
          return { rows: run.releases, key: releaseKey(release), repo, what: isRemoved ? `${path} wasn't removed` : `${path} couldn't be moved off ${branch}`, work }
        }),
      ...plan.branches.flatMap((branch) =>
        (['local', 'origin'] as const).flatMap((side) => {
          const copy = branch[side]
          const isOptedIn = !!optIn[optKey(branch)]
          if (!willDelete(copy, isOptedIn) || !('tip' in copy)) return []
          const { tip } = copy
          const work = () => deps.remove({ key, repo: branch.repo, branch: branch.branch, side, tip, optIn: isOptedIn, ...as })
          return [{ rows: run.copies, key: copyKey(branch, side), repo: branch.repo, what: `${branch.branch} (${side}) wasn't deleted`, work }]
        })
      )
    ]
  }

  /** Does a row and says how it went: why it failed, or null. */
  async function attempt(run: CloseOutRun, task: Task): Promise<string | null> {
    const mine = latest
    // Someone may have left meanwhile, and opened another stack's page.
    const show = () => mine === latest && change({ run: { ...run } })
    task.rows[task.key] = 'running'
    show()
    const least = new Promise((done) => setTimeout(done, closingPace.leastMs))
    const [result] = await Promise.all([task.work().catch((error): Outcome => ({ ok: false, message: message(error) })), least])
    if (!result.ok) {
      task.rows[task.key] = { failed: result.message }
      show()
      return result.message
    }
    task.rows[task.key] = 'done'
    if ('restore' in result && result.restore) addRestore(run, task.repo, result.restore)
    show()
    return null
  }

  /** Runs what's left of the plan, in order. A row that fails stops it there; the ones already done stay done. */
  async function carryOn(): Promise<void> {
    const plan = planOf(closing)
    if (!closing || !plan) return
    const { run: before } = closing
    const run: CloseOutRun = {
      status: 'running',
      workspaces: { ...before?.workspaces },
      releases: { ...before?.releases },
      copies: { ...before?.copies },
      folded: [],
      removed: [...(before?.removed ?? [])],
      restores: [...(before?.restores ?? [])]
    }
    change({ run, result: null })
    const letGo = deps.hold()
    for (const task of tasksOf(plan, { ...closing, run })) {
      if (task.rows[task.key] === 'done') continue
      const problem = await attempt(run, task)
      if (problem === null) continue
      run.status = 'stopped'
      change({ run: { ...run }, result: halted(stopped(closing), `${sentence(`${task.what}: ${problem}`)} Everything before it is done.`) })
      void letGo()
      return
    }
    run.status = 'done'
    change({ run: { ...run } })
    if (closedOutCompletely(plan, run, closing.optIn)) deps.forgetClaim(plan.key)
    void letGo()
  }

  /** Deletes a local copy that was kept for commits its PR didn't merge, once someone said so twice. */
  async function deleteAnyway(key: string): Promise<void> {
    const plan = planOf(closing)
    const branch = plan?.branches.find((other) => optKey(other) === key)
    if (!closing?.run || !plan || !branch || !canDeleteAnyway(branch, closing.run)) return
    const { local } = branch
    if (!('tip' in local)) return
    const mine = latest
    const { optIn } = closing
    const run: CloseOutRun = { ...closing.run, copies: { ...closing.run.copies }, restores: [...closing.run.restores] }
    change({ result: null })
    const input: DeleteCopy = { key: plan.key, repo: branch.repo, branch: branch.branch, side: 'local', tip: local.tip, optIn: false, anyway: true, ...modeOf(closing) }
    const problem = await attempt(run, { rows: run.copies, key: copyKey(branch, 'local'), repo: branch.repo, what: '', work: () => deps.remove(input) })
    if (closedOutCompletely(plan, run, optIn)) deps.forgetClaim(plan.key)
    if (problem && mine === latest) change({ result: { tone: 'danger', title: `${branch.branch} wasn't deleted`, lines: [sentence(problem)], choices: [] } })
  }

  /** Runs what was checked. What stopped a run may have changed things, so that's checked again first. */
  function run(): void {
    if (closing?.since !== null || !isUnfinished()) return
    if (!closing.run) return void carryOn()
    void check().then((isPlanned) => (isPlanned ? carryOn() : undefined))
  }

  return {
    now: () => closing,
    isRunning,
    /** Opens the page for a stack and checks it. One that's still running is shown as it stands. */
    open({ key, repo, mode }: { key: string; repo: string; mode?: 'forget' }): void {
      if (isRunning()) return
      closing = { key, repo, ...modeOf({ mode }), doing: null, since: null, check: null, problem: null, run: null, optIn: {}, remove: false, result: null }
      void check()
    },
    /** Shows a run that the panel was closed on. The row it was on may or may not have finished, so that's checked again. */
    resume(left: Closing): void {
      const wasRunning = left.run?.status === 'running'
      const result = wasRunning ? halted(stopped(left), 'The panel was closed. Everything marked done is done.') : left.result
      const over = (rows: Record<string, RowRun>) => Object.fromEntries(Object.entries(rows).filter(([, row]) => row !== 'running'))
      const run = left.run && {
        ...left.run,
        status: wasRunning ? ('stopped' as const) : left.run.status,
        workspaces: over(left.run.workspaces),
        releases: over(left.run.releases),
        copies: over(left.run.copies)
      }
      // The delete it was on may have gone through after the panel closed, and then nothing else would say how to undo it.
      if (left.run && run) for (const { repo, command } of onTheWay(planOf(left), left.run)) addRestore(run, repo, command)
      closing = { ...left, since: null, doing: null, result, run }
      deps.show()
    },
    /** Checks again, unless it's done. */
    recheck(): void {
      if (closing?.since === null && isUnfinished()) void check()
    },
    run,
    tick(key: string, isOn: boolean): void {
      if (closing && !closing.run) change({ optIn: { ...closing.optIn, [key]: isOn } })
    },
    setRemove(remove: boolean): void {
      if (isUnfinished()) change({ remove })
    },
    /** Asks once more before deleting a branch whose commits are nowhere else. */
    askAnyway(key: string): void {
      const branch = planOf(closing)?.branches.find((other) => optKey(other) === key)
      if (!branch || !closing?.run || !canDeleteAnyway(branch, closing.run)) return
      const warning = anyway(branch, closing.run) ?? ''
      const choice = { does: 'delete-anyway' as const, branch: optKey(branch), label: `Delete ${branch.branch}`, isRisky: true }
      change({ result: { tone: 'warning', title: `Delete ${branch.branch} and its commits?`, lines: [warning], choices: [{ does: 'dismiss', label: 'Keep it' }, choice] } })
    },
    choose(step: Step | ClosingStep): void {
      if (step.does === 'dismiss') change({ result: null })
      if (step.does === 'delete-anyway') void deleteAnyway(step.branch)
      if (step.does === 'carry-on') run()
    },
    onProgress({ label, state }: CheckStep): void {
      if (closing?.since != null && state === 'running') change({ doing: label })
    },
    /** The page was left. A run goes on; a check doesn't matter any more. */
    leave(): void {
      if (isRunning()) return
      latest++
      closing = null
      deps.remember(null)
    }
  }
}

/** What a stopped run did is no longer in the next check's plan. It stays where it was, so nothing under it moves up. */
function withDone({ check, run }: Closing, view: CloseOutView): CloseOutView {
  if (!run || view.kind !== 'plan' || check?.view.kind !== 'plan') return view
  const before = check.view
  const isDone = (rows: Record<string, RowRun>, ...keys: string[]) => keys.some((key) => rows[key] === 'done')
  return {
    ...view,
    workspaces: merge(before.workspaces, view.workspaces, ({ path }) => path, ({ path }) => isDone(run.workspaces, path)),
    releases: merge(before.releases, view.releases, releaseKey, (release) => isDone(run.releases, releaseKey(release))),
    branches: merge(before.branches, view.branches, optKey, (branch) => isDone(run.copies, copyKey(branch, 'local'), copyKey(branch, 'origin')))
  }
}

/** The new list in the old one's order, with what's done kept in its place. */
function merge<T>(before: T[], after: T[], keyOf: (item: T) => string, isDone: (item: T) => boolean): T[] {
  const left = new Map(after.map((item) => [keyOf(item), item]))
  const kept = before.flatMap((item) => {
    const next = left.get(keyOf(item))
    left.delete(keyOf(item))
    return next ?? (isDone(item) ? item : [])
  })
  return [...kept, ...left.values()]
}

function addRestore(run: CloseOutRun, repo: string, command: string): void {
  if (!run.restores.some((restore) => restore.command === command && restore.repo === repo)) run.restores = [...run.restores, { repo, command }]
}

/** What would put back the copies that were being deleted. */
function onTheWay(plan: Plan | null, run: CloseOutRun): CloseOutRun['restores'] {
  return (plan?.branches ?? []).flatMap((branch) =>
    (['local', 'origin'] as const).flatMap((side) => {
      const copy = branch[side]
      return run.copies[copyKey(branch, side)] === 'running' && 'tip' in copy ? [{ repo: branch.repo, command: restoreCommand(branch.branch, side, copy.tip) }] : []
    })
  )
}

const modeOf = ({ mode }: Pick<Closing, 'mode'>) => (mode ? { mode } : {})
const stopped = ({ mode }: Pick<Closing, 'mode'>) => (mode ? 'Forget stopped' : 'Close out stopped')
const halted = (title: string, line: string): Result => ({ tone: 'danger', title, lines: [line], choices: [{ does: 'carry-on', label: 'Check again and carry on' }] })
const sentence = (text: string) => text.replace(/\.?$/, '.')
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
