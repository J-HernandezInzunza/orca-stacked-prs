// What the close-out page shows, worked out from the check and the run. No DOM. Each row's words are closeout-view.ts's,
// shared with the components panel.
import type { BranchPlan } from '../closeout'
import { anyway, branchRow, closedOutCompletely, copyKey, doneSummary, optKey, releaseKey, releaseName, releaseRow, removes, summary, workspaceRow, type CloseOutRun, type RowMark, type RowView } from '../closeout-view'
import { DECLINED_WORD } from '../pr-host'
import type { CloseOutView } from '../protocol'
import type { Button } from './buttons'
import type { Closing, Plan } from './closer'
import { NOTICED_MS, WAITING, type Notice, type Page, type Status } from './page'

/** What can be done about a row: a tick, or a press that asks first. */
export type RowChoice = { id: string; label: string; isBlocked: boolean } & ({ kind: 'tick'; isOn: boolean } | { kind: 'press' })
export type ClosingItem = { key: string } & (
  | { kind: 'heading'; text: string; note: string }
  | { kind: 'work'; mark: RowMark; name: string; detail: string; note: string | null; choice: RowChoice | null }
  | { kind: 'choice'; choice: RowChoice; note: string }
  | { kind: 'note'; text: string }
  | { kind: 'restore'; repo: string; commands: string }
)
const WORDS = {
  'close-out': { name: 'Close out', action: 'Close out', doing: 'Closing out…', nothing: "There's nothing to close out yet." },
  forget: { name: 'Forget on this machine', action: 'Forget', doing: 'Forgetting…', nothing: "There's nothing to forget." }
}
/** The tick that isn't about one branch. */
export const REMOVE = 'remove-workspaces'

export function closingPageOf(closing: Closing, now: number): Page {
  const { check, problem, run, since } = closing
  const plan = check?.view.kind === 'plan' ? check.view : null
  const notice = problem ? { title: "Couldn't check the stack", text: problem, canRetry: true } : check ? whyNot(check.view) : null
  return {
    place: 'closing',
    title: closing.key,
    ticketUrl: null,
    subtitle: `${WORDS[closing.mode ?? 'close-out'].name} · ${plan ? [...new Set(plan.branches.map(({ repo }) => repo))].join(', ') || closing.repo : closing.repo}`,
    status: statusOf(closing, now),
    isBusy: since !== null || run?.status === 'running',
    isSettled: run?.status === 'done',
    body: notice ?? [],
    items: null,
    closing: notice ? null : { summary: plan ? summaryOf(plan, closing) : WAITING, items: plan ? itemsOf(plan, closing) : WAITING },
    buttons: buttonsOf(plan, closing),
    result: closing.result
  }
}

function summaryOf(plan: Plan, { run, optIn, remove }: Closing): string {
  return run?.status === 'done' ? doneSummary(plan, run, optIn) : summary(plan, optIn, remove).text
}

function buttonsOf(plan: Plan | null, { run, optIn, since, mode }: Closing): Button[] {
  const { name, action, doing, nothing } = WORDS[mode ?? 'close-out']
  const isRunning = run?.status === 'running'
  const isGone = !!plan && closedOutCompletely(plan, run, optIn)
  const back: Button = { action: 'back', text: 'Back to stack', isRunning: false, blocked: isRunning ? `${name} is running.` : isGone ? 'Nothing of the stack is left.' : null }
  if (run?.status === 'done') return [back, { action: 'list', text: 'All stacks', isRunning: false, blocked: null }]
  let blocked: string | null = null
  if (isRunning) blocked = `${name} is running.`
  else if (since !== null) blocked = 'Checking what would happen first.'
  else if (!plan) blocked = nothing
  return [back, { action: 'run', text: isRunning ? doing : run ? 'Carry on' : action, isRunning, blocked }]
}

function itemsOf(plan: Plan, closing: Closing): ClosingItem[] {
  const { check, run, optIn, remove } = closing
  const cli = !!check?.cli
  const isSettled = !!run && run.status !== 'stopped'
  const canRemove = plan.releases.some((release) => removes(release, true))
  const items: ClosingItem[] = []
  if (cli && plan.workspaces.length) {
    items.push({ key: 'heading:workspaces', kind: 'heading', text: 'Mark workspaces Completed', note: "On Orca's board. Nothing is deleted." })
    for (const workspace of plan.workspaces) {
      const planned = workspaceRow(workspace)
      items.push(work(`workspace:${workspace.id}`, workspace.branch, workspaceRow(workspace, run?.workspaces[workspace.path]), planned))
    }
  }
  if (plan.releases.length) {
    items.push({ key: 'heading:checkouts', kind: 'heading', text: 'Free the branches', note: "Git can't delete a branch that's checked out. One with uncommitted changes stays." })
    if (cli && canRemove) {
      const choice: RowChoice = { id: REMOVE, kind: 'tick', label: 'Remove the workspaces too', isOn: remove, isBlocked: isSettled }
      items.push({ key: 'choice:remove', kind: 'choice', choice, note: "Orca runs the repo's archive script, stops their terminals and deletes each folder, with ignored files like .env and node_modules." })
    }
    for (const release of plan.releases) {
      const key = releaseKey(release)
      items.push(work(`checkout:${key}`, releaseName(release), releaseRow(release, run?.releases[key], remove), releaseRow(release, undefined, remove)))
    }
    if (!cli && canRemove) items.push({ key: 'note:cli', kind: 'note', text: `${plan.mode === 'forget' ? 'Removing the workspaces' : 'Marking workspaces Completed or removing them'} needs Orca's CLI. Turn it on in Settings, under Stacked PRs.` })
  }
  const branches = plan.mode === 'forget' ? { text: 'Delete the local branches', note: "Origin and its PRs aren't touched. Each one can be put back with a command." } : { text: 'Delete the branches', note: 'Only what its PR merged. Each one can be put back with a command.' }
  items.push({ key: 'heading:branches', kind: 'heading', ...branches })
  const isOneRepo = new Set(plan.branches.map(({ repo }) => repo)).size === 1
  for (const branch of plan.branches) {
    const id = optKey(branch)
    const isOn = !!optIn[id]
    const copies = { local: run?.copies[copyKey(branch, 'local')], origin: run?.copies[copyKey(branch, 'origin')] }
    const row = work(`branch:${id}`, isOneRepo ? branch.branch : `${branch.branch} · ${branch.repo}`, branchRow(branch, copies, isOn), branchRow(branch, {}, false))
    const isDeclined = branch.local.action === 'opt-in' || branch.origin.action === 'opt-in'
    const isKept = branch.local.action === 'keep' && 'tip' in branch.local
    // Its place is there from the start, so nothing makes way for it once the run is over.
    if (isDeclined) row.choice = { id, kind: 'tick', label: 'Delete it anyway', isOn, isBlocked: !!run }
    else if (isKept) row.choice = { id, kind: 'press', label: copies.local === 'done' ? 'Deleted' : 'Delete anyway…', isBlocked: !canDeleteAnyway(branch, run) }
    items.push(row)
  }
  // Last, so they only add to the page's end as they come.
  for (const repo of new Set(run?.restores.map((restore) => restore.repo))) {
    items.push({ key: `restore:${repo}`, kind: 'restore', repo, commands: run!.restores.filter((restore) => restore.repo === repo).map(({ command }) => command).join('\n') })
  }
  return items
}

/** `planned` is the row before it was ticked or ran: its note stays, and what went wrong is said in the result instead. */
function work(key: string, name: string, row: RowView, planned: RowView): Extract<ClosingItem, { kind: 'work' }> {
  return { key, kind: 'work', mark: row.mark, name, detail: row.detail, note: planned.note, choice: null }
}

/** Whether a branch that was kept for its commits can go now: the run is over, and no other one is on its way. */
export const canDeleteAnyway = (branch: BranchPlan, run: CloseOutRun | null) => anyway(branch, run) !== null && !Object.values(run!.copies).includes('running')

/** Why there's nothing to close out, or null when there is. */
export function whyNot(view: CloseOutView): Notice | null {
  if (view.kind === 'plan') return null
  if (view.kind === 'no-stack') return { title: 'No stack here', text: "No local repo has this stack's branches any more.", canRetry: false }
  if (view.kind === 'not-yours') return { title: 'Not offered for this stack', text: view.message, canRetry: false }
  if (view.reason === 'prs-unavailable') return { title: "Can't close out yet", text: `Couldn't read the PRs in ${view.repos.join(', ')}, and they say what merged.`, canRetry: true }
  const declined = view.host ? DECLINED_WORD[view.host] : 'declined'
  return { title: "Can't close out yet", text: `Still open, or with no PR: ${view.branches.join(', ')}. Every PR has to be merged or ${declined} first.`, canRetry: true }
}

function statusOf({ since, doing, check, run, problem }: Closing, now: number): Status {
  const say = (text: string): Status => ({ tone: 'neutral', text, reason: null })
  // The panel does the run, and Orca closes it with its tab.
  if (run?.status === 'running') return say("Keep this tab open until it's done.")
  if (since !== null) return say(now - since < NOTICED_MS ? '' : `${doing ?? 'Checking'}…`)
  if (problem) return say('')
  const failed = check?.steps.filter(({ state }) => state === 'failed') ?? []
  if (failed.length) return { tone: 'warning', text: `Couldn't ${lowerFirst(failed[0].label)}${failed.length > 1 ? `, and ${failed.length - 1} more` : ''}.`, reason: failed.map(({ message }) => message).filter(Boolean).join(' ') || null }
  if (run) return say(run.status === 'done' ? 'Done' : 'Stopped')
  return say('Nothing has changed yet.')
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)
