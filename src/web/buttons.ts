// The stack's three buttons: which can be pressed now, and why the others can't. No DOM.
import { whyWait, type Agent } from './agent'
import { behindBase, commits, isBehind, nextStepOf, offParent, pushable, toSettle } from './next-step'
import type { Action } from './runner'
import type { Prs, Stack } from './loader'
import type { Result } from './result'
import { closable } from '../closeout-view'
import type { Ownership } from '../stack-list'

export type StackAction = Extract<Action, 'restack' | 'push' | 'update'>
/** `close-out` takes Update's place once every branch is done with; the rest are the close-out page's own. */
export type ButtonAction = StackAction | 'close-out' | 'back' | 'run' | 'list'
export type Button = {
  action: ButtonAction
  text: string
  isRunning: boolean
  /** Why it can't be pressed, or null when it can. */
  blocked: string | null
  /** Blocked, but pressing it says why. */
  canAsk?: boolean
  /** What it then says comes with a way on. */
  hasWayOn?: boolean
  /** The one to press next. */
  isNext?: boolean
  /** The longest its words get, which is the room it keeps. */
  widest?: string
}

const TYPICAL = 'Update from develop'
const DOING: Record<StackAction, string> = { update: 'Updating…', restack: 'Restacking…', push: 'Pushing…' }
export const NAMES: Record<Action, string> = { update: 'Update', restack: 'Restack', push: 'Push', 'take-origin': "Take origin's", repair: 'A fix', 'give-up': 'Undoing what Claude Code left' }

/** Why a stack isn't yours to close out. */
const WHOSE: Record<Ownership, string | null> = {
  mine: null,
  shared: 'Say whose stack this is first, under its branches.',
  'not-mine': "Only its owner closes it out. You can forget it on this machine, under its branches."
}

/** Blocked because there's nothing to do, which is fine. */
const NOTHING: Record<StackAction, string> = {
  update: 'Every branch is merged. Nothing is left to update.',
  restack: 'Every branch sits on the one below.',
  push: 'Origin has every branch as it is here.'
}

/** What pressing a blocked button says, when there's no more to offer. */
export function sayWhy({ action, blocked }: Button): Result {
  const verb = action.replace('-', ' ')
  const title = blocked === NOTHING[action as StackAction] ? `Nothing to ${verb}` : `Can't ${verb} yet`
  return { tone: 'neutral', title, lines: [blocked!], choices: [], isBrief: true }
}

type Now = { stack: Stack; owner: Ownership; prs: Prs | null; running: Action | null; agent?: Agent | null; isFetching: boolean }

/** The words Update keeps room for, on a base. A name shorter than most gets as much, so it moves nothing when it comes in. */
export function roomFor(base: string | null): string {
  const words = `Update from ${base ?? ''}`
  return words.length < TYPICAL.length ? TYPICAL : words
}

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
  const next = nextStepOf(now)
  const buttons: Button[] = (['update', 'restack', 'push'] as const).map((action) => ({
    action,
    text: running === action ? DOING[action] : idle[action],
    isRunning: running === action,
    blocked: busy ?? reasons[action],
    isNext: !busy && next === action
  }))
  buttons[0].widest = roomFor(base)
  // When Update or Restack is all it takes, pressing it says so and offers that.
  buttons[2].hasWayOn = !busy && !toSettle(stack, now.prs) && (offParent(stack).length > 0 || (toPush > 0 && !!behindBase(stack)))
  // Update has nothing left to do by then. The page it opens reads every repo's PRs before anything runs.
  if (closable(stack.entries, now.prs)) buttons[0] = { ...buttons[0], action: 'close-out', text: 'Close out…', isRunning: false, blocked: busy ?? WHOSE[now.owner], isNext: !busy && next === 'close-out' }
  return buttons.map((button) => ({ ...button, canAsk: !running && !!button.blocked }))
}

function whyNoUpdate({ stack, prs, isFetching }: Now): string | null {
  if (!stack.defaultBranch) return 'This repo has no base branch to update from.'
  if (stack.entries.every((e) => e.inDefault || prs?.byBranch[e.branch]?.state === 'MERGED')) return NOTHING.update
  // Both would run git in the same repo.
  return isFetching ? 'Fetching from origin…' : null
}

function whyNoRestack({ stack }: Now): string | null {
  const open = stack.entries.filter((e) => !e.inDefault)
  // The lowest branch being behind the base is Update's to fix.
  return open.slice(1).some(isBehind) ? null : NOTHING.restack
}

function whyNoPush({ stack, prs }: Now): string | null {
  // Pushed off its parent, a branch's PR would miss what's below it.
  const unsettled = toSettle(stack, prs)
  if (unsettled) return unsettled
  const [off] = offParent(stack)
  if (off) return `${off.branch} isn't on ${off.parent}. ${behindBase(stack) ? 'Update first, which restacks too.' : 'Restack first.'}`
  if (!pushable(stack).length) return NOTHING.push
  return whyStale(stack)
}

function whyStale(stack: Stack): string | null {
  const stale = behindBase(stack)
  return stale && `${stale.branch} is ${commits(stale.behind)} behind ${stale.defaultBranch}. Update first.`
}
