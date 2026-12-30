// What the web panel shows, worked out from what's been read. No DOM, so it's tested as plain data. The rows' rules (which
// badge, which tone) are tree.ts's, shared with the components panel.
import { KNOWN_HOSTS, type PrInfo } from '../pr-host'
import type { StackView } from '../protocol'
import { buildRows, type Badge, type StackRowView } from '../tree'
import { buttonsOf, type Button } from './buttons'
import type { Loaded, Problem, Stack } from './loader'
import type { Result } from './result'
import { IDLE, type Activity } from './runner'

export type Tone = Badge['tone']
/** Stands for something on its way, so its place is kept until it's read. */
export const WAITING = Symbol('waiting')
/** Something with a place of its own: on its way, then what it is, or null for nothing. */
export type Slot<T> = typeof WAITING | T | null
export type Pill = { text: string; tone: Tone; href?: string; tooltip?: string }
export type Row = {
  key: string
  /** The branch's name in two parts, so a long one is cut before its number. */
  name: string
  number: string
  isCurrent: boolean
  isFaded: boolean
  isBase: boolean
  tone: Tone
  state: Slot<Pill>
  detail: string
  pr: Slot<Pill>
  ci: Slot<Pill>
  /** What opening the row adds, as a term and its text. */
  more: { term: string; text: Slot<string> }[]
}
export type Status = { tone: 'neutral' | 'warning' | 'danger'; text: string; reason: string | null }
export type Notice = { title: string; text: string; canRetry: boolean }
export type Page = {
  title: Slot<string>
  ticketUrl: string | null
  subtitle: Slot<string>
  status: Status
  isBusy: boolean
  /** The branches, top of the stack first; or why there are none. */
  body: Row[] | typeof WAITING | Notice
  /** What can be done with the stack; null without one. */
  buttons: Button[] | typeof WAITING | null
  /** What the last action left to say. */
  result: Result | null
}

/** How long a check runs before the page says what it's still waiting for. */
const SLOW_MS = 8_000
/** A check that's over sooner than this isn't worth changing the words for. */
const NOTICED_MS = 500

export function pageOf(loaded: Loaded, now: number, activity: Activity = IDLE): Page {
  const { view } = loaded
  const status = statusOf(loaded, now)
  const isBusy = loaded.since !== null
  const { result } = activity
  if (!view) {
    const problem = loaded.problems.git
    const title = problem ? 'Stacked PRs' : WAITING
    const body = problem ? { title: "Couldn't read the stack", text: problem.message ?? '', canRetry: true } : WAITING
    return { title, ticketUrl: null, subtitle: problem ? null : WAITING, status, isBusy, body, buttons: problem ? null : WAITING, result }
  }
  if (view.kind !== 'stack') return { title: 'Stacked PRs', ticketUrl: null, subtitle: null, status, isBusy, body: noStack(view), buttons: null, result }
  const others = view.repos.filter((repo) => repo !== view.repo)
  return {
    title: view.key,
    ticketUrl: view.ticketUrl ?? null,
    subtitle: others.length ? `${view.repo} · also in ${others.join(', ')}` : view.repo,
    status,
    isBusy,
    body: rowsOf(view, loaded, now, activity),
    buttons: buttonsOf({ stack: view, prs: loaded.prs, running: activity.running, isFetching: loaded.waitingFor.includes('origin') }),
    result
  }
}

function rowsOf(stack: Stack, loaded: Loaded, now: number, { progress }: Activity): Row[] {
  const { prs, problems } = loaded
  const isWaiting = prs === null && !problems.prs
  // tree.ts takes null as "on their way" and holds back "in sync"; once they can't be read, git's word is all there is.
  const known = prs ?? (isWaiting ? null : { kind: 'unavailable' as const, reason: 'failed' as const })
  const entries = new Map(stack.entries.map((entry) => [entry.branch, entry]))
  return buildRows(stack, known, progress).map((row) => {
    const at = row.label.lastIndexOf('_')
    const base = { key: row.key, isCurrent: row.current, isFaded: row.faded, tone: row.tone ?? 'neutral' }
    if (row.isDefault) {
      const checked = stack.fetchedAt === null ? 'not fetched yet' : `fetched ${ago(stack.fetchedAt, now)}`
      return { ...base, isBase: true, name: row.label, number: '', state: { text: 'base', tone: 'neutral' }, detail: checked, pr: null, ci: null, more: [] }
    }
    const entry = entries.get(row.key)!
    const pr = prs?.byBranch[row.key]
    const [state, ...rest] = [...row.badges].sort((a, b) => SEVERITY.indexOf(b.tone) - SEVERITY.indexOf(a.tone))
    // Its own column says there's no PR.
    const detail = [...rest.map((badge) => badge.text), row.detail.replace(/( · )?no PR$/, '')].filter(Boolean).join(' · ')
    return {
      ...base,
      isBase: false,
      name: row.label.slice(0, at),
      number: row.label.slice(at),
      state: state ?? (isWaiting ? WAITING : null),
      detail,
      ...linksOf(row, isWaiting, prs !== null),
      more: [
        { term: 'State', text: row.badges.length ? row.badges.map((badge) => badge.text).join(', ') : WAITING },
        { term: 'Sits on', text: entry.parent ?? 'Unknown: the branch below is gone' },
        ...(entry.originOnly.length ? [{ term: 'Only on origin', text: entry.originOnly.join(', ') }] : []),
        ...(entry.worktree ? [{ term: 'Checked out in', text: entry.worktree }] : []),
        // Last, since it keeps two lines for a title that may only need one.
        { term: 'PR', text: isWaiting ? WAITING : prTitle(pr, prs !== null) }
      ]
    }
  })
}

const SEVERITY: Tone[] = ['neutral', 'success', 'accent', 'warning', 'danger']

function linksOf(row: StackRowView, isWaiting: boolean, isRead: boolean): Pick<Row, 'pr' | 'ci'> {
  // A merged branch says so itself.
  if (row.faded) return { pr: null, ci: null }
  if (isWaiting) return { pr: WAITING, ci: WAITING }
  if (row.pr) return { pr: row.pr, ci: row.ci }
  return { pr: { text: isRead ? 'no PR' : 'PR not read', tone: 'neutral' }, ci: null }
}

function prTitle(pr: PrInfo | undefined, isRead: boolean): string {
  if (!isRead) return 'Not read'
  return pr ? pr.title : 'None yet'
}

/** One line that's always there, so news and trouble change its words, not the page's shape. */
function statusOf(loaded: Loaded, now: number): Status {
  const { problems, view, viewReadAt, prs, prsReadAt, since } = loaded
  if (problems.git && view) {
    return { tone: 'danger', text: `Couldn't read the stack. Last read ${ago(viewReadAt, now)}.`, reason: problems.git.message ?? null }
  }
  if (problems.git) return { tone: 'neutral', text: since === null ? 'Trying again soon' : 'Trying again…', reason: null }
  if (problems.prs) {
    const last = prs ? ` Last read ${ago(prsReadAt, now)}.` : ''
    return { ...prProblem(problems.prs, last), reason: problems.prs.message ?? null }
  }
  if (problems.origin) {
    return { tone: 'warning', text: "Couldn't fetch from origin.", reason: problems.origin.message ?? null }
  }
  const waited = since === null ? 0 : now - since
  if (waited >= SLOW_MS) return { tone: 'neutral', text: `Still waiting for ${slowest(loaded)}…`, reason: null }
  if (waited >= NOTICED_MS) return { tone: 'neutral', text: 'Checking…', reason: null }
  return { tone: 'neutral', text: viewReadAt === null ? '' : `Checked ${ago(viewReadAt, now)}`, reason: null }
}

/** `last` is when the PRs on screen were read, if there are any. Short, so it fits the two lines a narrow sidebar has. */
function prProblem({ reason, host }: Problem, last: string): Pick<Status, 'tone' | 'text'> {
  if (reason === 'no-host') return { tone: 'neutral', text: `No PRs: origin isn't on ${KNOWN_HOSTS}.` }
  if (reason === 'cli-missing') return { tone: 'warning', text: `No PRs without the gh command.${last}` }
  if (reason === 'signed-out') return { tone: 'warning', text: `Bitbucket isn't connected.${last}` }
  if (reason === 'rejected') return { tone: 'danger', text: `Bitbucket rejected the token.${last}` }
  return { tone: 'warning', text: `Couldn't read PRs${host ? ` from ${host}` : ''}.${last}` }
}

function slowest({ waitingFor, prs }: Loaded): string {
  if (waitingFor.includes('git')) return 'git'
  if (waitingFor.includes('prs')) return prs?.host ?? 'the PRs'
  return 'origin'
}

function noStack(view: Exclude<StackView, { kind: 'stack' }>): Notice {
  const say = (title: string, text: string): Notice => ({ title, text, canRetry: false })
  if (view.kind === 'gone') return say(`${view.key} is gone`, 'No local repo has its branches any more.')
  if (view.kind === 'standalone') return say('No stack here', `${view.branch} isn't part of one. A stack's branches end in a number, like PROJ-1_1 and PROJ-1_2.`)
  switch (view.reason) {
    case 'no-workspace':
      return say('No workspace focused', 'Focus a workspace to see its stack.')
    case 'not-local':
      return say('Workspace is on another host', 'Only workspaces on this machine are read.')
    case 'unresolved':
      return say("Can't find this workspace's folder", "Orca's workspace list didn't name it.")
    case 'missing':
      return say("This workspace's folder is gone", 'Orca still lists it, but its folder was deleted.')
    case 'detached':
      return say('No branch checked out', 'Check out a branch to see its stack.')
    case 'not-a-repo':
      return say('Not a Git repository', 'This workspace has no Git branch to read.')
  }
}

export function ago(at: number | null, now: number): string {
  if (at === null) return 'earlier'
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / (60 * 24))}d ago`
}
