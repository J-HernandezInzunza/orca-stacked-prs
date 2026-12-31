// What to do with a stack next, in one line that's always there: the button it names stands out. No DOM.
import { closable } from '../closeout-view'
import type { Ownership } from '../stack-list'
import type { StaleBase } from '../restack'
import { parentLost } from '../tree'
import { whyWait, type Agent } from './agent'
import type { Prs, Stack } from './loader'

export type NextStep = { text: string; action: 'update' | 'restack' | 'push' | 'close-out' | null }
type Entry = Stack['entries'][number]

export const pushable = ({ entries }: Stack) => entries.filter((e) => e.needsPush && !e.inDefault && !e.mergedInto)
export const isBehind = (entry: Entry) => (entry.behind ?? 0) > 0
export const commits = (n: number) => `${n} ${n === 1 ? 'commit' : 'commits'}`

/** The lowest branch, when the base has moved on past it: a push is refused until Update. The worker fetches and looks again. */
export function behindBase({ entries, defaultBranch }: Stack): StaleBase | null {
  const lowest = entries.find((e) => !e.inDefault)
  if (!lowest?.local || !defaultBranch || lowest.parent !== defaultBranch || !isBehind(lowest)) return null
  return { branch: lowest.branch, defaultBranch, behind: lowest.behind! }
}

/** Branches that aren't on the one below, lowest first. */
export const offParent = ({ entries, defaultBranch }: Stack) => entries.filter((e) => !e.inDefault && !e.mergedInto && e.parent !== defaultBranch && isBehind(e))

/** What has to be settled by hand before the stack can go anywhere. */
export function toSettle({ entries }: Stack, prs: Prs | null): string | null {
  const lost = entries.find((e) => !e.inDefault && !e.mergedInto && parentLost(e, prs?.byBranch[e.branch]))
  if (lost) return `${lost.branch} has no known parent.`
  const merged = entries.find((e) => e.mergedInto)
  return merged ? `${merged.branch} was merged into ${merged.mergedInto}. Keep or undo that first.` : null
}

type Now = { stack: Stack; owner: Ownership; prs: Prs | null; agent?: Agent | null }

export function nextStepOf({ stack, owner, prs, agent = null }: Now): NextStep {
  const busy = whyWait(agent)
  if (busy) return { text: busy, action: null }
  if (closable(stack.entries, prs)) return { text: 'Every branch is done with.', action: owner === 'mine' ? 'close-out' : null }
  const unsettled = toSettle(stack, prs)
  if (unsettled) return { text: unsettled, action: null }

  const stale = behindBase(stack)
  const [off] = offParent(stack)
  const waiting = pushable(stack).length
  if (stale && off) return { text: `Update next. It also puts ${off.branch} back on ${off.parent}.`, action: 'update' }
  if (stale && waiting) return { text: `Update next. ${stale.branch} is ${commits(stale.behind)} behind ${stale.defaultBranch}.`, action: 'update' }
  if (off) return { text: `Restack next. ${off.branch} isn't on ${off.parent}.`, action: 'restack' }
  if (waiting) return { text: `Push next. ${waiting === 1 ? '1 branch has' : `${waiting} branches have`} changes that origin doesn't.`, action: 'push' }
  // Nothing waits for it, and a busy base moves all day.
  if (stale) return { text: `Origin is up to date. ${stale.defaultBranch} has ${commits(stale.behind)} more, for when you want ${stale.behind === 1 ? 'it' : 'them'}.`, action: null }
  return { text: 'Origin is up to date.', action: null }
}
