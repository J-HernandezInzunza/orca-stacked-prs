// The stack's three buttons: which can be pressed now, and why the others can't. No DOM.
import { whyWait, type Agent } from './agent'
import type { Action } from './runner'
import type { Prs, Stack } from './loader'
import { closable } from '../closeout-view'
import type { Ownership } from '../stack-list'
import { parentLost } from '../tree'

export type StackAction = Extract<Action, 'restack' | 'push' | 'update'>
/** `close-out` takes Update's place once every branch is done with; the rest are the close-out page's own. */
export type ButtonAction = StackAction | 'close-out' | 'back' | 'run' | 'list'
export type Button = {
  action: ButtonAction
  text: string
  isRunning: boolean
  /** Why it can't be pressed, or null when it can. */
  blocked: string | null
}

const DOING: Record<StackAction, string> = { update: 'Updating…', restack: 'Restacking…', push: 'Pushing…' }
export const NAMES: Record<Action, string> = { update: 'Update', restack: 'Restack', push: 'Push', 'take-origin': "Take origin's", repair: 'A fix' }

/** Why a stack isn't yours to close out. */
const WHOSE: Record<Ownership, string | null> = {
  mine: null,
  shared: 'Say whose stack this is first, under its branches.',
  'not-mine': "Only its owner closes it out. You can forget it on this machine, under its branches."
}

type Now = { stack: Stack; owner: Ownership; prs: Prs | null; running: Action | null; agent?: Agent | null; isFetching: boolean }

export function buttonsOf(now: Now): Button[] {
  const { stack, running } = now
  const base = stack.defaultBranch
  const toPush = pushable(stack).length
  const idle: Record<StackAction, string> = {
    update: base ? `Update from ${base}` : 'Update',
    restack: 'Restack',
    push: toPush ? `Push ${toPush} ${toPush === 1 ? 'branch' : 'branches'}` : 'Push'
  }
  const busy = running ? `${NAMES[running]} is running.` : whyWait(now.agent ?? null)
  const reasons = { update: whyNoUpdate(now), restack: whyNoRestack(now), push: whyNoPush(now) }
  const buttons: Button[] = (['update', 'restack', 'push'] as const).map((action) => ({
    action,
    text: running === action ? DOING[action] : idle[action],
    isRunning: running === action,
    blocked: busy ?? reasons[action]
  }))
  // Update has nothing left to do by then. The page it opens reads every repo's PRs before anything runs.
  if (closable(stack.entries, now.prs)) buttons[0] = { action: 'close-out', text: 'Close out…', isRunning: false, blocked: busy ?? WHOSE[now.owner] }
  return buttons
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
