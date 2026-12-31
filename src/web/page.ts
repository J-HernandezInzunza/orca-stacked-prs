// What the web panel shows, worked out from what's been read. No DOM, so it's tested as plain data. The rows' rules (which
// badge, which tone) are tree.ts's, shared with the components panel.
import { KNOWN_HOSTS, type PrInfo } from '../pr-host'
import type { StackView } from '../protocol'
import { ownership, type Claims } from '../stack-list'
import { buildRows, parentLost, type Badge, type StackRowView } from '../tree'
import { resolving, type Agent } from './agent'
import type { AccountsPart } from './accounts-page'
import { buttonsOf, type Button } from './buttons'
import type { ClosingItem } from './closing-page'
import type { ListItem } from './list-page'
import { stackIn, type Loaded, type Problem, type Prs, type Stack } from './loader'
import { ownerOf, type Owner } from './owner'
import { repairsOf, type Repair } from './repairs'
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
  /** It, or a branch it sits on, isn't on the one below: its card stands aside. */
  isOff: boolean
  /** Whether it's joined to the card under it: `apart` when it sits on another one, or on nothing here. */
  link: 'joined' | 'broken' | 'apart'
  /** Its PR's title, where there's room for it. */
  title: Slot<string>
  state: Slot<Pill>
  detail: string
  pr: Slot<Pill>
  ci: Slot<Pill>
  /** What opening the row adds, as a term and its text. */
  more: { term: string; text: Slot<string>; isLong?: boolean }[]
}
export type Status = {
  tone: 'neutral' | 'warning' | 'danger'
  text: string
  reason: string | null
  /** Connecting Bitbucket is what helps, so that's offered instead of the reason. */
  canConnect?: boolean
}
export type Notice = { title: string; text: string; canRetry: boolean }
export type Page = {
  place: 'stack' | 'list' | 'closing' | 'accounts'
  title: Slot<string>
  ticketUrl: string | null
  subtitle: Slot<string>
  status: Status
  isBusy: boolean
  /** It's all done, so Refresh has nothing left to check. */
  isSettled?: boolean
  /** The branches, top of the stack first; or why there are none. */
  body: Row[] | typeof WAITING | Notice
  /** The list of every stack; null on a stack's page. */
  items: ListItem[] | typeof WAITING | null
  /** The close-out page: what it comes to, and each part of it. */
  closing?: { summary: Slot<string>; items: ClosingItem[] | typeof WAITING } | null
  /** Under the branches of a stack with someone else's commits. */
  owner?: Owner | null
  /** After that, what one press can put right. Last, since they come with the PRs. */
  repairs?: Repair[]
  /** The Bitbucket and Jira page. */
  accounts?: AccountsPart
  /** What can be done with the stack; null without one. */
  buttons: Button[] | typeof WAITING | null
  /** What the last action left to say. */
  result: Result | null
}

/** How long a check runs before the page says what it's still waiting for. */
const SLOW_MS = 8_000
/** A check that's over sooner than this isn't worth changing the words for. */
export const NOTICED_MS = 500

/** Claude Code on the stack's conflict, and what it has to say. */
export type Helping = { agent: Agent | null; result: Result | null }

export function pageOf(loaded: Loaded, now: number, activity: Activity = IDLE, claims: Claims = {}, helping: Helping = { agent: null, result: null }): Page {
  const { view } = loaded
  const status = statusOf(loaded, now)
  const isBusy = loaded.since !== null
  // What an action left to say is about its own stack, and so are the choices it offers.
  const own = view?.kind === 'stack' && view.key === activity.key ? activity.result : null
  const result = own ?? helping.result
  const page = { place: 'stack' as const, ticketUrl: null, items: null, status, isBusy, result }
  if (!view) {
    const problem = loaded.problems.git
    // One opened from the list is known by name before it's read.
    const title = stackIn(loaded.workspace)?.key ?? (problem ? 'Stacked PRs' : WAITING)
    const body = problem ? { title: "Couldn't read the stack", text: problem.message ?? '', canRetry: true } : WAITING
    return { ...page, title, subtitle: problem ? null : WAITING, body, buttons: problem ? null : WAITING }
  }
  if (view.kind !== 'stack') {
    const text = view.kind === 'gone' ? 'No local repo has its branches any more.' : ''
    return { ...page, title: 'Stacked PRs', subtitle: null, body: { title: whyNoStack(view), text, canRetry: false }, buttons: null }
  }
  const others = view.repos.filter((repo) => repo !== view.repo)
  return {
    ...page,
    title: view.key,
    ticketUrl: view.ticketUrl ?? null,
    subtitle: others.length ? `${view.repo} · also in ${others.join(', ')}` : view.repo,
    body: rowsOf(view, loaded, now, { ...resolving(helping.agent), ...activity.progress }),
    owner: ownerOf(view, claims),
    repairs: repairsOf(view, loaded.prs, activity, helping.agent),
    buttons: buttonsOf({ stack: view, owner: ownership(view, claims), prs: loaded.prs, running: activity.running, agent: helping.agent, isFetching: loaded.waitingFor.includes('origin') })
  }
}

function rowsOf(stack: Stack, loaded: Loaded, now: number, progress: Activity['progress']): Row[] {
  const { prs, problems } = loaded
  const isWaiting = prs === null && !problems.prs
  // tree.ts takes null as "on their way" and holds back "in sync"; once they can't be read, git's word is all there is.
  const known = prs ?? (isWaiting ? null : { kind: 'unavailable' as const, reason: 'failed' as const })
  const hasHost = problems.prs?.reason !== 'no-host'
  const entries = new Map(stack.entries.map((entry) => [entry.branch, entry]))
  const place = placesOf(stack, prs)
  // A step changes a branch's state and nothing else: what's beside it stays put until the run is over.
  const steps = new Map(buildRows(stack, known, progress).map((row) => [row.key, progress[row.key] && row.badges[0]]))
  return buildRows(stack, known, {}).map((row, i, all) => {
    const at = row.label.lastIndexOf('_')
    const base = { key: row.key, isCurrent: row.current, isFaded: row.faded, ...place(row.key, all[i + 1]?.key) }
    if (row.isDefault) {
      const checked = stack.fetchedAt === null ? 'not fetched yet' : `fetched ${ago(stack.fetchedAt, now)}`
      return { ...base, isBase: true, name: row.label, number: '', title: null, state: { text: 'base', tone: 'neutral' }, detail: checked, pr: null, ci: null, more: [] }
    }
    const entry = entries.get(row.key)!
    const pr = prs?.byBranch[row.key]
    const [worst, ...rest] = [...row.badges].sort((a, b) => SEVERITY.indexOf(b.tone) - SEVERITY.indexOf(a.tone))
    const step = steps.get(row.key)
    const says = (badge: Badge, parent: string | null) => (parent && badge.text === `${entry.behind} behind` ? parent : badge.text)
    const inFull = (badge: Badge) => says(badge, entry.parent && `${entry.behind} behind ${entry.parent}`)
    const state = step ? { ...step, text: step.text.replace('Claude Code ', '') } : worst && { ...worst, text: says(worst, behindWhat(entry, stack.defaultBranch)) }
    // Its own column says there's no PR.
    const elsewhere = base.link === 'apart' && entry.parent ? [`on ${entry.parent}`] : []
    const detail = [...elsewhere, ...rest.map(inFull), row.detail.replace(/( · )?no PR$/, '')].filter(Boolean).join(' · ')
    return {
      ...base,
      isBase: false,
      name: row.label.slice(0, at),
      number: row.label.slice(at),
      title: isWaiting ? WAITING : (pr?.title ?? null),
      state: state ?? (isWaiting ? WAITING : null),
      detail,
      ...linksOf(row, isWaiting, prs !== null, hasHost),
      more: [
        { term: 'State', text: row.badges.length ? row.badges.map(inFull).join(', ') : WAITING },
        { term: 'Sits on', text: placeOf(entry) },
        ...(entry.commit ? [{ term: 'Last commit', text: entry.commit }] : []),
        ...(entry.originOnly.length ? [{ term: 'Only on origin', text: entry.originOnly.join(', '), isLong: true }] : []),
        ...(entry.worktree ? [{ term: 'Checked out in', text: entry.worktree, isLong: true }] : []),
        { term: 'PR', text: isWaiting ? WAITING : prTitle(pr, prs !== null) }
      ]
    }
  })
}

/** The commit it's built on, which isn't its parent's latest once that has moved on. */
function placeOf({ parent, sitsOn, behind }: Stack['entries'][number]): string {
  if (!parent) return 'Unknown: the branch below is gone'
  return sitsOn ? `${parent} at ${sitsOn}${behind ? ', not its latest' : ''}` : parent
}

/** Short enough for the state's place: the base by name if that fits, and a branch by its number. */
function behindWhat({ parent }: Stack['entries'][number], base: string | null): string | null {
  if (!parent) return null
  if (parent !== base) return `behind ${parent.slice(parent.lastIndexOf('_'))}`
  return `behind ${parent.length <= 'develop'.length ? parent : 'base'}`
}

/**
 * Where each branch stands, as in the plugin's logo: joined to the one below through their dots, or aside with the link
 * gone. A branch comes off the stack when it's behind its parent or its parent is gone, and takes what sits on it along.
 * The base moving on breaks the lowest link too, but the stack itself is fine, so nothing stands aside for that.
 */
function placesOf(stack: Stack, prs: Prs | null) {
  const entries = new Map(stack.entries.map((entry) => [entry.branch, entry]))
  const isBehind = (branch: string) => {
    const entry = entries.get(branch)
    return !!entry && !entry.inDefault && ((entry.behind ?? 0) > 0 || parentLost(entry, prs?.byBranch[branch]))
  }
  const isOff = (branch: string | null): boolean => {
    const entry = branch === null ? undefined : entries.get(branch)
    if (!entry || entry.inDefault) return false
    const isOnBase = entry.parent !== null && entry.parent === stack.defaultBranch
    return (isBehind(entry.branch) && !isOnBase) || isOff(entry.parent)
  }
  return (branch: string, below: string | undefined): Pick<Row, 'isOff' | 'link'> => {
    const parent = entries.get(branch)?.parent
    const isNext = !!parent && (below === parent || below === `default:${parent}`)
    return { isOff: isOff(branch), link: isBehind(branch) ? 'broken' : isNext ? 'joined' : 'apart' }
  }
}

const SEVERITY: Tone[] = ['neutral', 'success', 'accent', 'warning', 'danger']

function linksOf(row: StackRowView, isWaiting: boolean, isRead: boolean, hasHost: boolean): Pick<Row, 'pr' | 'ci'> {
  // A merged branch says so itself, and without a PR host there's nothing to say.
  if (row.faded || !hasHost) return { pr: null, ci: null }
  if (isWaiting) return { pr: WAITING, ci: WAITING }
  // In its own column a number is enough.
  if (row.pr) return { pr: { ...row.pr, text: row.pr.text.replace('PR ', '') }, ci: row.ci }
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
export function prProblem({ reason, host }: Problem, last: string): Omit<Status, 'reason'> {
  if (reason === 'no-host') return { tone: 'neutral', text: `No PRs: origin isn't on ${KNOWN_HOSTS}.` }
  if (reason === 'cli-missing') return { tone: 'warning', text: `No PRs without the gh command.${last}` }
  if (reason === 'signed-out') return { tone: 'warning', text: `Bitbucket isn't connected.${last}`, canConnect: true }
  if (reason === 'rejected') return { tone: 'danger', text: `Bitbucket rejected the token.${last}`, canConnect: true }
  return { tone: 'warning', text: `Couldn't read PRs${host ? ` from ${host}` : ''}.${last}` }
}

function slowest({ waitingFor, prs }: Loaded): string {
  if (waitingFor.includes('git')) return 'git'
  if (waitingFor.includes('prs')) return prs?.host ?? 'the PRs'
  return 'origin'
}

/** Why a workspace has no stack to show. The list takes the page's place then, with this under its title. */
export function whyNoStack(view: Exclude<StackView, { kind: 'stack' }>): string {
  if (view.kind === 'gone') return `${view.key} is gone`
  if (view.kind === 'standalone') return `${view.branch} isn't part of a stack`
  return NO_WORKSPACE[view.reason]
}

const NO_WORKSPACE: Record<Extract<StackView, { kind: 'none' }>['reason'], string> = {
  'no-workspace': 'No workspace is focused',
  'not-local': 'This workspace is on another host',
  unresolved: "This workspace's folder can't be found",
  missing: "This workspace's folder was deleted",
  detached: 'This workspace has no branch checked out',
  'not-a-repo': "This workspace isn't a Git repository"
}

export function ago(at: number | null, now: number): string {
  if (at === null) return 'earlier'
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / (60 * 24))}d ago`
}
