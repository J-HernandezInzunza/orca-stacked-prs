// What's wrong with a stack's PRs that one press can put right, for the end of its page: a PR aimed at the wrong branch, and
// one that merged into its parent instead of the base. No DOM. What counts as wrong is tree.ts's.
import { foldable, wrongTarget } from '../tree'
import type { Prs, Stack } from './loader'
import { whyWait, type Agent } from './agent'
import type { RepairStep } from './result'
import type { Activity } from './runner'

export type Repair = {
  key: string
  title: string
  text: string
  choices: { step: RepairStep; label: string; isRunning: boolean; isBlocked: boolean; isRisky?: boolean }[]
}

/** One at a time, and not while Restack, Push, Update or Claude Code is at it. */
export function repairsOf(stack: Stack, prs: Prs | null, { running, repair }: Pick<Activity, 'running' | 'repair'> = { running: null }, agent: Agent | null = null): Repair[] {
  const byBranch = prs?.byBranch ?? {}
  const base = stack.defaultBranch ?? 'the base branch'
  const choice = (does: RepairStep['does'], branch: string, label: string) => ({
    step: { does, branch },
    label,
    isRunning: repair?.does === does && repair.branch === branch,
    isBlocked: !!running || !!whyWait(agent)
  })
  // The top of the stack first, as its rows are.
  return [...stack.entries].reverse().flatMap((entry): Repair[] => {
    const { branch, parent, mergedInto } = entry
    const pr = byBranch[branch]
    if (mergedInto) {
      const text = `Its PR merged into ${mergedInto} on origin, not ${base}. Keeping it leaves ${mergedInto} with both, and ${branch} leaves the stack. Undoing it puts origin's ${mergedInto} back and pushes ${branch} again, so it needs a new PR.`
      const choices = [choice('keep-merge', branch, `Keep in ${mergedInto}`), { ...choice('undo-merge', branch, 'Undo the merge'), isRisky: true }]
      return [{ key: `merged:${branch}`, title: `${branch} was merged into ${mergedInto}`, text, choices }]
    }
    if (foldable(entry, pr)) {
      const text = `PR #${pr.id} merged into ${parent}, but origin's ${parent} was pushed over since. Folding puts ${branch} back into ${parent} and takes it off the stack.`
      return [{ key: `fold:${branch}`, title: `${parent} lost ${branch}'s merge`, text, choices: [choice('fold-merge', branch, `Fold into ${parent}`)] }]
    }
    if (wrongTarget(entry, stack.entries, byBranch)) {
      const text = `PR #${pr.id} targets ${pr.destination}, and ${branch} sits on ${parent}.`
      return [{ key: `target:${branch}`, title: `${branch}'s PR targets the wrong branch`, text, choices: [choice('retarget', branch, `Target ${parent}`)] }]
    }
    return []
  })
}
