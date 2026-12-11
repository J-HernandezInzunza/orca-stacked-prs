// The stacks list, the panel's home: how stacks group, and what each row says. Pure, so it's tested on its own.
import { DECLINED_WORD } from './pr-host'
import type { PrCounts, PrsUnread, RepoSummary, StackAuthors, StackStatus, StackSummary } from './protocol'
import type { Badge } from './tree'

/** Every branch has a merged or declined PR: what Close out needs before it's offered. */
export function readyToCloseOut(status: PrCounts | PrsUnread | undefined): boolean {
  return status?.kind === 'ok' && status.open === 0 && status.none === 0 && status.merged + status.declined > 0
}

/** A stack with no workspace and no commit in this many days goes in the fold: most are old branches never deleted. */
export const RECENT_DAYS = 30

/** Recent stacks show; older ones fold away, their PRs read only once the fold opens. */
export function splitByAge(stacks: StackSummary[], now: number) {
  const since = now - RECENT_DAYS * 24 * 60 * 60 * 1000
  const recent = stacks.filter((s) => s.focused || s.workspaces > 0 || (s.lastCommitAt !== null && s.lastCommitAt >= since))
  return { recent, older: stacks.filter((s) => !recent.includes(s)) }
}

export type Ownership = 'mine' | 'shared' | 'not-mine'

/** What the person said about a shared stack, by key; the panel keeps it in the plugin's storage. */
export type Claims = Record<string, Exclude<Ownership, 'shared'>>

/**
 * Whose a stack is, from who wrote its commits; a shared one's claim, when the person made one, says
 * which way it goes. One with nothing to count (a fresh branch), or whose repo doesn't know your
 * email, reads as yours: only what's sure isn't is set aside.
 */
export function ownership(stack: { key: string; authors?: StackAuthors | null }, claims: Claims = {}): Ownership {
  if (!stack.authors || stack.authors.others.length === 0) return 'mine'
  if (stack.authors.mine === 0) return 'not-mine'
  return claims[stack.key] ?? 'shared'
}

/**
 * Your stacks first, ready to close out ahead of the rest (PRs still loading included), so a finished
 * one isn't forgotten. Then shared stacks, then ones that aren't yours, whatever their PRs say.
 */
export function groupStacks(stacks: StackSummary[], statuses: Record<string, StackStatus>, claims: Claims = {}) {
  const mine = stacks.filter((s) => ownership(s, claims) === 'mine')
  const ready = mine.filter((s) => readyToCloseOut(statuses[s.key]))
  return {
    ready,
    inProgress: mine.filter((s) => !ready.includes(s)),
    shared: stacks.filter((s) => ownership(s, claims) === 'shared'),
    notMine: stacks.filter((s) => ownership(s, claims) === 'not-mine')
  }
}

/** How a stack's commits split, for the claim prompt: "You wrote 2 of 6 commits; Dana Reyes 4." */
export function authorSplit(authors: StackAuthors): string {
  const total = authors.mine + authors.others.reduce((sum, o) => sum + o.commits, 0)
  const others = authors.others.map((o) => `${o.name} ${o.commits}`).join(', ')
  return `You wrote ${authors.mine} of ${total} commits; ${others}.`
}

/**
 * A row's PR pills, one per state in its own tone, so a card reads at a glance; null while its PRs are
 * on their way. A stack that isn't `mine` never reads ready to close out: closing it out is its
 * owner's call, so its PRs are only counted.
 */
export function statusBadges(status: PrCounts | PrsUnread | undefined, mine = true): Badge[] | null {
  if (!status) return null
  if (status.kind === 'unavailable') return [{ text: UNREAD_PILL[status.reason ?? 'failed'] ?? 'PRs unknown', tone: 'neutral' }]
  if (mine && readyToCloseOut(status)) return [{ text: 'ready to close out', tone: 'success' }]
  const declined = status.host ? DECLINED_WORD[status.host] : 'declined'
  const pills: Badge[] = []
  if (status.open) pills.push({ text: `${status.open} open`, tone: 'accent' })
  if (status.merged) pills.push({ text: `${status.merged} merged`, tone: 'success' })
  if (status.declined) pills.push({ text: `${status.declined} ${declined}`, tone: 'danger' })
  if (status.none) pills.push({ text: status.none === 1 ? '1 without a PR' : `${status.none} without PRs`, tone: 'neutral' })
  return pills
}

/** A pill for PRs that can't be read: why, when it's something the person can fix. */
const UNREAD_PILL: Partial<Record<NonNullable<PrsUnread['reason']>, string>> = {
  'signed-out': 'not connected',
  rejected: 'token rejected',
  'cli-missing': 'gh missing'
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * The line under a stack's key: its repo (or how many), branches, and workspaces when it has any; then
 * who wrote one with none of your commits.
 */
export function stackMeta(stack: StackSummary): string {
  const repos = stack.repos.length === 1 ? stack.repos[0] : count(stack.repos.length, 'repo', 'repos')
  const parts = [repos, count(stack.branches.length, 'branch', 'branches')]
  if (stack.workspaces) parts.push(count(stack.workspaces, 'workspace', 'workspaces'))
  if (ownership(stack) === 'not-mine') parts.push(`by ${(stack.authors?.others ?? []).map((o) => o.name).join(', ')}`)
  return parts.join(' · ')
}

/** A shared stack's split for its card, first names only: "you 2 · Dana 4". */
export function splitLabel(authors: StackAuthors): string {
  return [`you ${authors.mine}`, ...authors.others.map((o) => `${o.name.split(' ')[0]} ${o.commits}`)].join(' · ')
}

/**
 * One repo's line on the card of a stack in several repos: its branches, how many aren't pushed (null
 * with none), and its own PR pills, null while they load. Counts only: whether the stack is ready to
 * close out is the whole stack's to say, on its key row.
 */
export function repoLine(repo: RepoSummary, status: StackStatus | undefined) {
  const own = status?.repos.find((r) => r.repo === repo.repo)
  return {
    branches: count(repo.branches, 'branch', 'branches'),
    unpushed: repo.unpushed ? `${repo.unpushed} not pushed` : null,
    pills: statusBadges(own, false)
  }
}
