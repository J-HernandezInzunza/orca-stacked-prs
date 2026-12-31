// Which of a stack's buttons comes next, so that one can stand out, and what stands in a push's way. No DOM.
import { closable } from '../closeout-view'
import type { Ownership } from '../stack-list'
import type { StaleBase } from '../restack'
import { parentLost } from '../tree'
import { whyWait, type Agent } from './agent'
import type { Prs, Stack } from './loader'

export type NextStep = 'update' | 'restack' | 'push' | 'close-out' | null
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
  if (whyWait(agent)) return null
  if (closable(stack.entries, prs)) return owner === 'mine' ? 'close-out' : null
  if (toSettle(stack, prs)) return null
  const isOff = offParent(stack).length > 0
  const isWaiting = pushable(stack).length > 0
  // Update restacks too. With nothing to push it's no hurry: a busy base moves all day.
  if (behindBase(stack)) return isOff || isWaiting ? 'update' : null
  if (isOff) return 'restack'
  return isWaiting ? 'push' : null
}
