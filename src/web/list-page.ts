// What the list of every stack shows, worked out from what's been read. No DOM. Which group a stack is in, and what its line
// says, are stack-list.ts's rules, shared with the components panel.
import type { StackStatus, StackSummary } from '../protocol'
import { groupStacks, ownership, readyToCloseOut, RECENT_DAYS, splitByAge, splitLabel, stackMeta, statusBadges, type Claims } from '../stack-list'
import { SET_BASE } from '../names'
import type { Badge } from '../tree'
import type { Listed } from './lister'
import { ago, NOTICED_MS, prProblem, WAITING, type Page, type Pill, type Slot, type Status } from './page'

/** Its place in the list is kept by `key`, so it slides when it changes group. */
export type ListItem = { key: string } & (
  | { kind: 'heading' | 'note'; text: string }
  | { kind: 'older'; text: string; isOpen: boolean }
  | {
      kind: 'stack'
      stack: string
      isCurrent: boolean
      isReady: boolean
      detail: string
      /** What its PRs come to: the first thing to know, then the rest. */
      pills: [Slot<Pill>, Slot<Pill>]
      /** Each repo's part, for a stack in several. */
      repos: { name: string; detail: string; pill: Slot<Pill> }[]
    }
)

const NO_STACKS = { title: 'No stacks', text: "Stacks are found by name, like PROJ-1_1 and PROJ-1_2, in Orca's repos on this machine.", canRetry: false }

export type Around = {
  /** Why the list is showing when nobody asked for it, like a workspace that isn't on a stack. */
  reason: string | null
  /** The focused workspace's stack, null without one; undefined when only the list itself can say. */
  current: string | null | undefined
}

export function listPageOf(listed: Listed, now: number, { reason, current }: Around = { reason: null, current: undefined }): Page {
  const { found, problem, since } = listed
  const page = { place: 'list' as const, title: 'All stacks', ticketUrl: null, status: statusOf(listed, now), isBusy: since !== null, body: [], buttons: null, result: null }
  if (!found) {
    if (!problem) return { ...page, subtitle: reason ?? WAITING, items: WAITING }
    return { ...page, subtitle: reason, items: [], body: { title: "Couldn't read the stacks", text: problem, canRetry: true } }
  }
  const { stacks } = found
  const subtitle = reason ?? `${stacks.length} on this machine`
  return stacks.length ? { ...page, subtitle, items: itemsOf(listed, now, current) } : { ...page, subtitle, items: [], body: NO_STACKS }
}

function itemsOf(listed: Listed, now: number, current: Around['current']): ListItem[] {
  const { stacks, claims, noBase, unmatched } = listed.found!
  const { recent, older } = splitByAge(stacks, now)
  const { ready, inProgress, shared, notMine } = groupStacks(recent, listed.placedBy, claims)
  const olderGroups = groupStacks(older, listed.placedBy, claims)
  const group = (text: string, members: StackSummary[]): ListItem[] =>
    members.length ? [{ key: `heading:${text}`, kind: 'heading', text }, ...members.map(card)] : []
  const card = (stack: StackSummary) => cardOf(stack, listed, claims, current === undefined ? stack.focused : stack.key === current)
  const note = (key: string, text: string): ListItem => ({ key: `note:${key}`, kind: 'note', text })
  return [
    ...group('Ready to close out', ready),
    ...group('In progress', inProgress),
    ...group('Shared', shared),
    ...group('Not mine', notMine),
    ...(recent.length ? [] : [note('recent', `No stack has a workspace or a commit in the last ${RECENT_DAYS} days.`)]),
    ...(older.length ? [{ key: 'older', kind: 'older' as const, text: `${older.length} older ${older.length === 1 ? 'stack' : 'stacks'}`, isOpen: listed.isOlderOpen }] : []),
    ...(listed.isOlderOpen ? Object.values(olderGroups).flat().map(card) : []),
    ...(noBase.length ? [note('base', `No base branch found on origin for ${noBase.join(', ')}, so its stacks aren't sorted by who wrote them. ${SET_BASE}`)] : []),
    ...(unmatched.length
      ? [note('email', `Your git email matches no commit in ${unmatched.join(', ')}, so its stacks aren't sorted by who wrote them. Add your other emails in Settings, under Stacked PRs.`)]
      : [])
  ]
}

function cardOf(stack: StackSummary, listed: Listed, claims: Claims, isCurrent: boolean): ListItem {
  const owner = ownership(stack, claims)
  const isMine = owner === 'mine'
  // A failed read leaves the last PRs on the card; the status line says they're old.
  const status = listed.prs[stack.key]?.status ?? listed.unread[stack.key]
  const isRead = !!status || !isWaiting(listed)
  const parts = stack.perRepo.length > 1 ? stack.perRepo : []
  return {
    key: `stack:${stack.key}`,
    kind: 'stack',
    stack: stack.key,
    isCurrent,
    isReady: isMine && readyToCloseOut(status),
    detail: [stackMeta(stack), ...(owner === 'shared' && stack.authors ? [splitLabel(stack.authors)] : [])].join(' · '),
    pills: isRead ? twoPills(statusBadges(status, isMine) ?? []) : [WAITING, WAITING],
    repos: parts.map(({ repo, branches, unpushed }) => {
      const own = (status as StackStatus | undefined)?.repos?.find((part) => part.repo === repo)
      const count = `${branches} ${branches === 1 ? 'branch' : 'branches'}`
      return { name: repo, detail: unpushed ? `${count}, ${unpushed} not pushed` : count, pill: isRead ? firstPill(statusBadges(own, false) ?? []) : WAITING }
    })
  }
}

/** Before a list's first check is over, a stack without PRs just hasn't had its turn. */
const isWaiting = (listed: Listed) => listed.since !== null

/** The first has the first place to itself, and the others share the second. */
function twoPills([first, ...rest]: Badge[]): [Pill | null, Pill | null] {
  return [first ?? null, onePill(rest)]
}

/** A repo's line has room for one; pointing at it says the rest. */
function firstPill(badges: Badge[]): Pill | null {
  return badges.length ? { ...badges[0], tooltip: badges.map((badge) => badge.text).join(', ') } : null
}

function onePill(badges: Badge[]): Pill | null {
  if (!badges.length) return null
  const tooltip = badges.map((badge) => badge.text).join(', ')
  const text = tooltip.replace(/without (a PR|PRs)/, 'no PR')
  return { text, tone: badges.length === 1 ? badges[0].tone : 'neutral', tooltip }
}

function statusOf({ found, foundAt, problem, unread, waitingFor, since }: Listed, now: number): Status {
  if (problem) {
    if (found) return { tone: 'danger', text: `Couldn't read the stacks. Last read ${ago(foundAt, now)}.`, reason: problem }
    return { tone: 'neutral', text: since === null ? 'Trying again soon' : 'Trying again…', reason: null }
  }
  const waited = since === null ? 0 : now - since
  if (waited >= NOTICED_MS) return { tone: 'neutral', text: waitingFor.length ? `Reading PRs: ${waitingFor.length} to go…` : 'Checking…', reason: null }
  // One reason is enough: fixing it, or its retry, brings the next one up.
  const worst = Object.values(unread).find(({ reason }) => reason !== 'no-host')
  if (worst) return { ...prProblem({ reason: worst.reason ?? 'failed', host: worst.host }, ''), reason: worst.message }
  return { tone: 'neutral', text: foundAt === null ? '' : `Checked ${ago(foundAt, now)}`, reason: null }
}
