// What an action left to say, and the ways to go on from there. No DOM. A push that went through says nothing: the branches
// already do.
import type { FixResult, HandedOver, PushResult, RestackResult, StaleBase } from '../restack'
import type { Fix, RetargetResult, StackAuthors } from '../protocol'
import { commits } from './next-step'
import type { Tone } from './page'

/** Something the person can do with a stack. `take-origin` takes origin's copy of a branch. */
export type Step =
  | { does: 'restack' | 'update' | 'push' | 'push-anyway' | 'push-overwrite' | 'dismiss' }
  | { does: 'take-origin'; branch: string }
  /** Hands the conflict that Restack or Update hit to Claude Code. */
  | { does: 'resolve'; action: 'restack' | 'update' }
  /** Undoes what Claude Code left halfway in a folder of its own. */
  | { does: 'give-up' }
  | AgentStep
  | RepairStep
/** About Claude Code, once it's at work (agent.ts). */
export type AgentStep = { does: 'show-terminal' | 'check-agent' | 'close-agent' }
/** Puts one branch's PR right (repairs.ts). */
export type RepairStep = { does: 'retarget' | 'keep-merge' | 'undo-merge' | 'fold-merge'; branch: string }
/** Something the person can do on the close-out page. `delete-anyway` names the branch by its repo too (`optKey`). */
export type ClosingStep = { does: 'carry-on' } | { does: 'delete-anyway'; branch: string }
/** A step offered as a button in a result. */
export type Choice = (Step | ClosingStep) & { label: string; isRisky?: boolean }

export type Result = {
  tone: Tone
  title: string
  lines: string[]
  /** The first is the one to take. */
  choices: Choice[]
  /** It only said nothing had to be done, so it goes away by itself. */
  isBrief?: boolean
  /** Claude Code took over, so agent.ts says the rest instead. */
  agent?: HandedOver
}

export const GIVE_UP: Choice = { does: 'give-up', label: 'Undo what it left', isRisky: true }
export const GIVING_UP = 'Undoing that drops what it was in the middle of. Every branch goes back to its last commit.'

export function restackResult(action: 'restack' | 'update', result: RestackResult, base: string, stale: StaleBase | null = null): Result {
  const isUpdate = action === 'update'
  if (result.kind === 'refused' && result.reason === 'left-halfway') {
    return { tone: 'warning', title: 'Claude Code left this halfway', lines: [result.detail, GIVING_UP], choices: [GIVE_UP] }
  }
  if (result.kind === 'refused') return { tone: 'warning', title: isUpdate ? "Can't update" : "Can't restack", lines: [result.detail], choices: [] }
  if (result.kind === 'conflict') return conflict(action, result)
  const dropped = result.dropped?.length ? [`Dropped, already in ${base}: ${result.dropped.join(', ')}.`] : []
  if (!result.moved.length) {
    const title = isUpdate ? `Already on the latest ${base}` : 'Already stacked'
    const lines = isUpdate ? ['Nothing to move.', ...dropped] : ['Every branch sits on the one below.']
    return { tone: 'neutral', title, lines, choices: [], isBrief: !dropped.length }
  }
  // Restack left the base as it was, so a push would be refused.
  if (stale && !isUpdate) {
    const lines = [`Moved ${result.moved.join(', ')}.`, `${stale.branch} is ${commits(stale.behind)} behind ${base}, so update before you push.`]
    return { tone: 'success', title: 'Restacked', lines, choices: [{ does: 'update', label: `Update from ${base}` }] }
  }
  return {
    tone: 'success',
    title: isUpdate ? `Updated from ${base}` : 'Restacked',
    lines: [`Moved ${result.moved.join(', ')}.`, ...dropped, 'Push to update the PRs.'],
    choices: [{ does: 'push', label: 'Push' }]
  }
}

function conflict(action: 'restack' | 'update', { agent, agentError, claude }: Extract<RestackResult, { kind: 'conflict' }>): Result {
  const title = 'Two branches change the same lines'
  if (agent) return { tone: 'accent', title, lines: [], choices: [], agent }
  const lines = ['The rebase was undone, so nothing changed.']
  if (agentError) lines.push(`Couldn't start Claude Code: ${agentError}`)
  if (claude === 'missing') lines.push('With Claude Code installed, it can resolve conflicts like this one.')
  const choices: Choice[] = claude === 'available' ? [{ does: 'resolve', action, label: 'Resolve with Claude Code' }] : []
  return { tone: 'danger', title, lines, choices }
}

export function pushResult({ pushed, failed, staleBase, held, notOnParent, mergedInto }: PushResult): Result | null {
  const warn = (title: string, lines: string[], choices: Choice[] = []): Result => ({ tone: 'warning', title: `${title}: nothing pushed`, lines, choices })
  if (notOnParent) {
    const line = `${notOnParent.join(', ')} isn't on its parent yet.`
    if (!staleBase) return warn('Not restacked', [line], [{ does: 'restack', label: 'Restack' }])
    const { defaultBranch: base, branch } = staleBase
    return warn('Not restacked', [line, `${branch} is behind ${base} too. Update takes care of both.`], [{ does: 'update', label: `Update from ${base}` }])
  }
  if (mergedInto) return warn('Merged into a parent', [`${mergedInto.map((m) => `${m.branch} was merged into ${m.into}`).join('; ')}. Keep the merge or undo it first.`])
  if (held) {
    const takes = held.filter((h) => h.canTake).map((h): Choice => ({ does: 'take-origin', branch: h.branch, label: `Take origin's ${h.branch}` }))
    const lines = held.map((h) => `${h.branch}: ${h.commits.join(', ')}`)
    return warn("Origin has commits you don't", [...lines, 'Overwriting origin drops them there.'], [...takes, { does: 'push-overwrite', label: 'Overwrite origin', isRisky: true }])
  }
  if (staleBase) {
    const { branch, behind, defaultBranch: base } = staleBase
    const line = `${branch} is ${commits(behind)} behind ${base}. Update first, or every branch gets pushed again after it.`
    return warn(`${base} moved`, [line], [{ does: 'update', label: `Update from ${base}` }, { does: 'push-anyway', label: 'Push anyway' }])
  }
  if (!failed.length) return null
  const lines = failed.map((f) => `${f.branch}: ${f.message}`)
  if (pushed.length) lines.push(`Pushed: ${pushed.join(', ')}.`)
  return { tone: 'danger', title: 'Push failed', lines, choices: [] }
}

const FIXED: Record<Fix, [done: string, failed: string]> = {
  'take-origin': ["Took origin's", "Couldn't take origin's"],
  'keep-merge': ['Merge kept', "Couldn't keep the merge"],
  'undo-merge': ['Merge undone', "Couldn't undo the merge"],
  'fold-merge': ['Folded', "Couldn't fold it"]
}

export function fixResult(fix: Fix, result: FixResult): Result {
  const [done, failed] = FIXED[fix]
  if (!result.ok) return { tone: 'danger', title: failed, lines: [result.message], choices: [] }
  return { tone: 'success', title: done, lines: [result.detail], choices: [] }
}

/** One that went well needs no words: its repair goes, and the branch says so. */
export function retargetResult(result: RetargetResult): Result | null {
  return result.ok ? null : { tone: 'danger', title: "Couldn't retarget the PR", lines: [result.message], choices: [] }
}

/** Asked before a push that rewrites branches someone else has commits on. */
export function askBeforePush(key: string, authors: StackAuthors): Result {
  const names = authors.others.map((other) => other.name).join(', ')
  const whose = authors.mine ? `${names} also has commits on ${key}.` : `${key} is by ${names}.`
  return {
    tone: 'warning',
    title: "Push to someone else's branches?",
    lines: [whose, 'Push rewrites the branches on origin, and the open PRs with them.'],
    choices: [
      { does: 'push', label: 'Push' },
      { does: 'dismiss', label: 'Cancel' }
    ]
  }
}
