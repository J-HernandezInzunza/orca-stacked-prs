// Runs Restack, Push and Update for a workspace, and keeps what each left to say. Switching workspaces doesn't stop one:
// its result waits where it was started. No DOM; every change goes out through `show`.
import { parseStackBranch } from '../names'
import type { Fix, RetargetResult, StackAuthors } from '../protocol'
import type { FixResult, HandedOver, ProgressEvent, PushResult, RestackResult } from '../restack'
import type { Stack } from './loader'
import { behindBase, offParent } from './next-step'
import { askBeforePush, fixResult, pushResult, restackResult, retargetResult, type RepairStep, type Result, type Step } from './result'

export type Action = 'restack' | 'push' | 'update' | 'take-origin' | 'repair' | 'give-up'

/** What's going on in one workspace. */
export type Activity = {
  /** The stack it's about, to tell its branches from another's. */
  key: string | null
  running: Action | null
  /** Which repair that is. */
  repair?: RepairStep | null
  /** Each branch's last step in what's running. */
  progress: Record<string, ProgressEvent>
  result: Result | null
}
export const IDLE: Activity = { key: null, running: null, progress: {}, result: null }

type Target = { key: string; repo: string }
export type RunnerDeps = {
  restack(target: Target): Promise<RestackResult>
  update(target: Target): Promise<RestackResult>
  push(target: Target & { anyway: boolean; overwrite?: boolean }): Promise<PushResult>
  fix(target: Target & { branch: string; fix: Fix }): Promise<FixResult>
  retarget(target: Target & { branch: string }): Promise<RetargetResult>
  /** Redoes it, and starts Claude Code on the conflict. */
  resolve(target: Target & { action: 'restack' | 'update' }): Promise<RestackResult>
  /** Undoes what Claude Code left halfway; says why if it couldn't. */
  giveUp(target: Target): Promise<{ message: string | null }>
  /** Claude Code was started. */
  follow(workspace: string | null, stack: Stack, agent: HandedOver): void
  /** The commits' authors to ask about before a push, or null when the stack is yours. */
  othersOn(stack: Stack): Promise<StackAuthors | null>
  /** Stops reading the workspace's stack; what it returns reads it again and resolves once git is in. */
  hold(workspace: string | null): () => Promise<void>
  show(): void
}

/** `leastMs`: how long an action shows as running, so a quick one isn't a blink. `briefMs`: how long "nothing to do" stays. */
export const pace = { leastMs: 400, briefMs: 8_000 }

export function createRunner(deps: RunnerDeps) {
  const activities = new Map<string | null, Activity>()
  const activityIn = (workspace: string | null) => activities.get(workspace) ?? IDLE

  function change(workspace: string | null, changes: Partial<Activity>): void {
    activities.set(workspace, { ...activityIn(workspace), ...changes })
    deps.show()
  }

  function tell(workspace: string | null, key: string, result: Result): void {
    if (activityIn(workspace).running) return
    change(workspace, { key, result })
    fadeBrief(workspace, result)
  }
  function fadeBrief(workspace: string | null, result: Result | null): void {
    if (result?.isBrief) setTimeout(() => activityIn(workspace).result === result && change(workspace, { result: null }), pace.briefMs)
  }

  async function run(workspace: string | null, stack: Stack, action: Action, work: () => Promise<Result | null>, repair: RepairStep | null = null): Promise<void> {
    if (activityIn(workspace).running) return
    const release = deps.hold(workspace)
    change(workspace, { key: stack.key, running: action, repair, progress: {}, result: null })
    const [result] = await Promise.all([work().catch((error): Result => failure(action, error)), new Promise((done) => setTimeout(done, pace.leastMs))])
    // The branches, the result and the freed buttons change together, once git has the outcome.
    await release()
    if (result?.agent) deps.follow(workspace, stack, result.agent)
    change(workspace, { running: null, repair: null, progress: {}, result: result?.agent ? null : result })
    fadeBrief(workspace, result)
  }

  function start(workspace: string | null, stack: Stack, step: Step): Promise<unknown> {
    const target = { key: stack.key, repo: stack.repo }
    const base = stack.defaultBranch ?? 'the base branch'
    const push = (how: { anyway: boolean; overwrite?: boolean }) => run(workspace, stack, 'push', async () => pushResult(await deps.push({ ...target, ...how })))
    switch (step.does) {
      case 'restack':
        return run(workspace, stack, 'restack', async () => restackResult('restack', await deps.restack(target), base, behindBase(stack)))
      case 'update':
        return run(workspace, stack, 'update', async () => restackResult('update', await deps.update(target), base))
      case 'push': {
        const staleBase = behindBase(stack) ?? undefined
        const off = offParent(stack).map((entry) => entry.branch)
        if (!staleBase && !off.length) return push({ anyway: false })
        // It's known to be refused, so there's no need to try.
        change(workspace, { key: stack.key, result: pushResult({ pushed: [], failed: [], staleBase, ...(off.length && { notOnParent: off }) }) })
        break
      }
      case 'push-anyway':
        return push({ anyway: true })
      case 'push-overwrite':
        // The base was checked just before this was offered.
        return push({ anyway: true, overwrite: true })
      case 'take-origin':
        return run(workspace, stack, 'take-origin', async () => fixResult('take-origin', await deps.fix({ ...target, branch: step.branch, fix: 'take-origin' })))
      case 'keep-merge':
      case 'undo-merge':
      case 'fold-merge': {
        const { does: fix, branch } = step
        return run(workspace, stack, 'repair', async () => fixResult(fix, await deps.fix({ ...target, branch, fix })), step)
      }
      case 'retarget':
        return run(workspace, stack, 'repair', async () => retargetResult(await deps.retarget({ ...target, branch: step.branch })), step)
      case 'resolve': {
        const { action } = step
        return run(workspace, stack, action, async () => restackResult(action, await deps.resolve({ ...target, action }), base))
      }
      case 'give-up':
        return run(workspace, stack, 'give-up', async () => {
          const { message } = await deps.giveUp(target)
          return message === null ? null : { tone: 'danger', title: FAILED['give-up'], lines: [message], choices: [] }
        })
      case 'dismiss':
        change(workspace, { result: null })
    }
    return Promise.resolve()
  }

  return {
    activityIn,
    start,
    /** Says something in an action's place. */
    say: (workspace: string | null, { key }: Stack, result: Result) => tell(workspace, key, result),
    /** The Push button: asks first when the branches aren't only yours. */
    async push(workspace: string | null, stack: Stack): Promise<void> {
      const authors = await deps.othersOn(stack)
      if (authors) change(workspace, { key: stack.key, result: askBeforePush(stack.key, authors) })
      else await start(workspace, stack, { does: 'push' })
    },
    /** A step of an action. The worker names only the branch, which says whose it is. */
    onProgress(event: ProgressEvent): void {
      const key = parseStackBranch(event.branch)?.key
      for (const [workspace, { running, key: its, progress }] of activities) {
        if (running && its === key) change(workspace, { progress: { ...progress, [event.branch]: event } })
      }
    }
  }
}

const FAILED: Record<Action, string> = { restack: 'Restack failed', push: 'Push failed', update: 'Update failed', 'take-origin': "Couldn't take origin's", repair: "That didn't work", 'give-up': "Couldn't undo it" }

function failure(action: Action, error: unknown): Result {
  return { tone: 'danger', title: FAILED[action], lines: [error instanceof Error ? error.message : String(error)], choices: [] }
}
