// The stack's three buttons: which can be pressed now, and why the others can't. No DOM.
import type { Action } from './runner'
import type { Prs, Stack } from './loader'
import { parentLost } from '../tree'

export type StackAction = Extract<Action, 'restack' | 'push' | 'update'>
export type Button = {
  action: StackAction
  text: string
  isRunning: boolean
  /** Why it can't be pressed, or null when it can. */
  blocked: string | null
}

const DOING: Record<StackAction, string> = { update: 'Updating…', restack: 'Restacking…', push: 'Pushing…' }
export const NAMES: Record<Action, string> = { update: 'Update', restack: 'Restack', push: 'Push', 'take-origin': "Take origin's" }

type Now = { stack: Stack; prs: Prs | null; running: Action | null; isFetching: boolean }

export function buttonsOf(now: Now): Button[] {
  const { stack, running } = now
  const base = stack.defaultBranch
  const toPush = pushable(stack).length
  const idle: Record<StackAction, string> = {
    update: base ? `Update from ${base}` : 'Update',
    restack: 'Restack',
    push: toPush ? `Push ${toPush} ${toPush === 1 ? 'branch' : 'branches'}` : 'Push'
  }
  const reasons = { update: whyNoUpdate(now), restack: whyNoRestack(now), push: whyNoPush(now) }
  return (['update', 'restack', 'push'] as const).map((action) => ({
    action,
    text: running === action ? DOING[action] : idle[action],
    isRunning: running === action,
    blocked: running ? `${NAMES[running]} is running.` : reasons[action]
  }))
}

const pushable = ({ entries }: Stack) => entries.filter((e) => e.needsPush && !e.inDefault && !e.mergedInto)
const isBehind = (entry: Stack['entries'][number]) => (entry.behind ?? 0) > 0
const noCheckout = ({ key, current }: Stack) => (current === null ? `Check out one of ${key}'s branches in a workspace first.` : null)

function whyNoUpdate({ stack, prs, isFetching }: Now): string | null {
  if (!stack.defaultBranch) return 'This repo has no base branch to update from.'
  if (stack.entries.every((e) => e.inDefault || prs?.byBranch[e.branch]?.state === 'MERGED')) return 'Every branch is merged. Nothing is left to update.'
  // Both would run git in the same repo.
  return noCheckout(stack) ?? (isFetching ? 'Fetching from origin…' : null)
}

function whyNoRestack({ stack }: Now): string | null {
  const open = stack.entries.filter((e) => !e.inDefault)
  // The lowest branch being behind the base is Update's to fix.
  if (!open.slice(1).some(isBehind)) return 'Every branch sits on the one below.'
  return noCheckout(stack)
}

function whyNoPush({ stack, prs }: Now): string | null {
  const open = stack.entries.filter((e) => !e.inDefault && !e.mergedInto)
  // Pushed off its parent, a branch's PR would miss what's below it.
  const lost = open.find((e) => parentLost(e, prs?.byBranch[e.branch]))
  if (lost) return `${lost.branch} has no known parent.`
  const off = open.find((e) => e.parent !== stack.defaultBranch && isBehind(e))
  if (off) return `${off.branch} isn't on ${off.parent}. Restack first.`
  const merged = stack.entries.find((e) => e.mergedInto)
  if (merged) return `${merged.branch} was merged into ${merged.mergedInto}. Keep or undo that first.`
  return pushable(stack).length ? null : 'Origin has every branch as it is here.'
}
