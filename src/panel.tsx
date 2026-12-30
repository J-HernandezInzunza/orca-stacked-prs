// The stack of the focused workspace as one colored card per branch, top first, with Update, Restack and Push. The worker does the git work.
// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  host,
  IconButton,
  Input,
  Link,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  update,
  Stack,
  Text,
  Toolbar,
  type CalloutProps,
  type OrcaNode,
  type PanelContext,
  type ReadonlyAtom
} from 'orca'
import type { DeleteResult } from './cleanup'
import type { BranchPlan } from './closeout'
import { CheckList, CloseOutView, type CloseOutActions, type CloseOutState } from './closeout-panel'
import {
  closable,
  closeOutWait,
  closedOutCompletely,
  copyKey,
  optKey,
  playback,
  releaseKey,
  removes,
  STEPS,
  stepKeeps,
  upsertStep,
  type CloseOutRun,
  type RowRun,
  type StepNumber
} from './closeout-view'
import { jiraTeam } from './jira'
import { parseStackBranch, SET_BASE } from './names'
import type { CliResult } from './orca-cli'
import { KNOWN_HOSTS } from './pr-host'
import type { BitbucketStatus, CheckStep, CloseOutCheck, Fix, PrsView, RetargetResult, StackStatus, StackSummary, StackView } from './protocol'
import type { FixResult, ProgressEvent, PushResult, RestackResult } from './restack'
import type { StackEntry } from './stack'
import { authorSplit, groupStacks, ownership, readyToCloseOut, RECENT_DAYS, repoLine, splitByAge, splitLabel, stackMeta, statusBadges, type Claims, type Ownership } from './stack-list'
import { buildRows, foldable, parentLost, repoTab, wrongTarget, type Badge as TreeBadge, type RepoTab } from './tree'

/** The worker's last answer; null while the first one is on its way. */
const view = atom<StackView | null>(null)
/**
 * A stack opened from the list, by key, or a repo tab chosen on it, by key and repo; null follows the
 * focused workspace. Without a repo the worker picks the focused folder's, else the first.
 */
const opened = atom<{ key: string; repo?: string } | null>(null)
/** The tabs of the shown stack's other repos, read from git; empty for a stack in one repo. */
const repoTabs = atom<Record<string, RepoTab>>({})
/** The list of every stack is showing: All stacks was pressed, or the focused workspace isn't on a stack. */
const listing = atom(false)
/** Every stack with a local branch or a workspace; null until the first list arrives. */
const stackList = atom<StackSummary[] | null>(null)
/** Repos where your user.email matches no commit, so their stacks aren't sorted by who wrote them. */
const unmatchedRepos = atom<string[]>([])
const noBaseRepos = atom<string[]>([])
/** Whose each shared stack is, as the person said: kept in storage, so it outlasts the panel. */
const claims = atom<Claims>('claims', {}, { persist: 'storage' })

/** Claims a shared stack as yours or not, or with null takes the claim back. */
function setClaim(key: string, claim: Claims[string] | null): void {
  update(claims, (all) => {
    const { [key]: _dropped, ...rest } = all
    return claim === null ? rest : { ...rest, [key]: claim }
  })
}
/** Each listed stack's PRs, by key, as this load's reads arrive from their hosts: what its pills say. */
const statuses = atom<Record<string, StackStatus>>({})
/**
 * The PRs the list is grouped by: the last load's, kept in storage so the next one opens grouped.
 * Taken from `statuses` once a load's reads are all in, so cards move once rather than as each lands.
 */
const placed = atom<Record<string, StackStatus>>('listStatuses', {}, { persist: 'storage' })
/** The fold of older stacks is open: only then are their PRs read. */
const olderOpen = atom(false)
/** The stack's PRs; null while they're on their way. */
const prs = atom<PrsView | null>(null)
/** Connect Bitbucket's form: what's typed, whether it's on its way, and why the last try failed. */
export type BitbucketForm = { email: string; token: string; connecting: boolean; error: string | null }
const NO_FORM: BitbucketForm = { email: '', token: '', connecting: false, error: null }
/** The token sits here only while it's typed: Save clears it before sending, and nothing persists it. */
const bitbucketForm = atom<BitbucketForm>(NO_FORM)
/**
 * The Atlassian page, open in place of the stack or the list: the Bitbucket account as Bitbucket last
 * answered (null while it's asked), and whether Replace token opened the form. Null while it's closed.
 */
export type AtlassianPageState = {
  status: BitbucketStatus | null
  replacing: boolean
  error?: string
  /** Connect's or Disconnect's steps while they run, in place of the account. */
  steps?: CheckStep[]
  /** What the last Disconnect did, above the form it brought back. */
  notice?: string
}
const atlassianPage = atom<AtlassianPageState | null>(null)
/** The Atlassian page was open: a reloaded panel reopens it. Only the flag is kept, never what's in the form. */
const atlassianOpen = atom('atlassianOpen', false, { persist: 'plugin' })
/** The Jira Cloud team ticket links go to (`<team>.atlassian.net`); '' for no links. The worker reads it from storage. */
const savedJiraTeam = atom('jiraTeam', '', { persist: 'storage' })
/** The Jira field while it's edited (null shows what's saved), and why the last Save was refused. */
export type JiraField = { team: string; draft: string | null; error: string | null }
const jiraDraft = atom<{ draft: string | null; error: string | null }>({ draft: null, error: null })
/** Every repo's PRs, for a stack in several repos: Close out waits for all of them. Null while on their way. */
const stackStatus = atom<StackStatus | null>(null)
/** True while a refresh (stack, then PRs) is on its way. */
const loading = atom(true)
/** True while a check pass fetches from origin (Refresh, a first look): Update waits, so git doesn't run beside it. */
const fetchingOrigin = atom(false)
/** What the last Restack or Push did; cleared on the next action. */
type ActionName = 'restack' | 'push' | 'update' | 'retarget' | 'fix'
export type Outcome =
  | { action: 'restack' | 'update'; result: RestackResult }
  | { action: 'push'; result: PushResult }
  | { action: 'fix'; fix: Fix; result: FixResult }
  /** The request itself failed (the worker threw or timed out). */
  | { action: 'failed'; during: ActionName; message: string }
  | { action: 'retarget'; result: RetargetResult }
const outcome = atom<Outcome | null>(null)
/**
 * Claude Code resolving a conflict in this workspace. Only Orca's `done` makes it `finished`; git alone
 * moves it between `working` and `restacked` (branches on their parents, clean tree), since git can't
 * tell whether Claude Code is done. `closed`: its terminal is gone and its branches landed. Only Dismiss
 * or Close Claude Code clears it. `note`: what a check you asked for found still unfinished.
 */
export type AgentState = {
  terminalId: string
  branches: string[]
  state: 'working' | 'waiting' | 'stopped' | 'restacked' | 'finished' | 'closed'
  note?: string
  /** The repo its rebase runs in, so its checks look there whichever repo is shown. */
  repo?: string
}
/**
 * Each workspace's Claude Code, by the workspace that started it. In the plugin's storage rather than
 * persisted per workspace, so a hand-off that lands after a switch, or a panel reload, can't lose it.
 */
const agents = atom<Record<string, AgentState>>('agents', {}, { persist: 'storage' })
/** The shown workspace's Claude Code, from `agents`; written only through setAgent. */
const agent = atom<AgentState | null>(null)
/** Each branch's latest step from the running (or last) action. */
const progress = atom<Record<string, ProgressEvent>>({})
/** Why the last stack read failed, if it did. */
const readError = atom<string | null>(null)
/** Why the last fetch from origin failed, if it did. */
const fetchError = atom<string | null>(null)
/** The action on its way, if any. */
const busy = atom<ActionName | null>(null)
/** The fix on its way, so its button can say it's working. */
const fixing = atom<{ branch: string; fix: Fix } | null>(null)
/** Push was pressed on a stack that isn't yours: it waits for Push anyway or Cancel. */
const pushAsked = atom(false)

/** Pushes; on a stack that isn't yours, asks first, since Push rewrites someone else's branches on origin. */
function push(): Promise<void> | void {
  const shownView = read(view)
  const yours = shownView?.kind !== 'stack' || ownership(shownView, read(claims)) === 'mine'
  if (!yours) return set(pushAsked, true)
  return runAction('push')
}

function confirmPush(): Promise<void> {
  set(pushAsked, false)
  return runAction('push')
}
const closeOut = atom<CloseOutState | null>(null)
/** Whether the person can see the panel; set in setup. */
let visible: ReadonlyAtom<boolean> | null = null
let wasVisible = true

// Everything above shows one workspace: the focused one. Switching clears it, and work that
// started in another workspace reports nothing here. Reset in setup.
type WorkspaceId = string | null
/** The focused workspace, from `workspace.changed`; undefined until its first event. */
let shown: WorkspaceId | undefined
/** Workspaces fetched from origin since the panel opened: the first look at each fetches. */
let fetched = new Set<string>()
/** A stack's repos fetched since the panel opened, as `key repo`: the first visit to a repo tab fetches it. */
let fetchedRepos = new Set<string>()
/** Each workspace's action on its way. */
let running = new Map<WorkspaceId | undefined, ActionName>()
/**
 * How long a "nothing to do" result stays, and how often git is checked while Claude Code works. Then
 * Close out's pace, so each step and row visibly runs even when the worker answers at once: how long a
 * check step spins at least, the pause between steps, how long the finished checklist stays, how long a
 * row spins at least, and how long a finished step stays open before it folds. Last, how often the PRs
 * are read again while a CI build runs. Tests shorten them.
 */
export const timing = {
  quietResultMs: 8000,
  agentPollMs: 10_000,
  checkSpinMs: 350,
  checkGapMs: 60,
  checkHoldMs: 500,
  rowSpinMs: 250,
  foldDelayMs: 400,
  /** Connect's check and Disconnect's removal spin at least this long, so a fast answer doesn't flash past. */
  connectSpinMs: 700,
  /** How long their last step holds at ✓ or ! before the page shows the result. */
  connectHoldMs: 500,
  ciPollMs: 30_000
}

let quietTimer: ReturnType<typeof setTimeout> | undefined
/** A git check for Claude Code's work is on its way. */
let polling = false
/** A read of the PRs for running CI is on its way. */
let pollingCi = false

/** A push that went through: the PR pills already say so, so it shows nothing. */
function pushedCleanly(next: Outcome): boolean {
  if (next.action !== 'push') return false
  const { failed, staleBase, held, notOnParent, mergedInto } = next.result
  return !failed.length && !staleBase && !held && !notOnParent && !mergedInto
}

/** A result that changed nothing: it's only true when shown, so it clears itself. */
function changedNothing(next: Outcome): boolean {
  if (next.action === 'restack' || next.action === 'update') {
    return next.result.kind === 'done' && !next.result.moved.length && !next.result.dropped?.length
  }
  return false
}

function showOutcome(next: Outcome): void {
  clearTimeout(quietTimer)
  set(outcome, pushedCleanly(next) ? null : next)
  if (!changedNothing(next)) return
  quietTimer = setTimeout(() => {
    if (read(outcome) === next) set(outcome, null)
  }, timing.quietResultMs)
}

function dismissOutcome(): void {
  clearTimeout(quietTimer)
  set(outcome, null)
}

/** Bumped by each stack read; an answer a newer read overtook is dropped. */
let latest = 0
/**
 * Fetches on their way: the panel shows loading until they're done, and the PRs stay cleared (a
 * check pass, see fetchAndRefresh) until the read after the fetch puts them back.
 */
let fetching = 0
/** Bumped by each setup: a fetch from an earlier mount, ending late, leaves this one's count and reads alone. */
let mounted = 0
/**
 * The list's PR reads started alongside a fetch from origin, with the list they read. The list read
 * after the fetch waits for them and reads again only the stacks the fetch changed.
 */
let readingAlongside: { stacks: StackSummary[]; done: Promise<void> } | null = null

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The key of the stack on screen: every request but `stack.get` names the stack it's about. */
function shownKey(): string {
  const shownView = read(view)
  if (shownView?.kind !== 'stack') throw new Error('No stack is shown.')
  return shownView.key
}

/** The stack on screen, by key and the repo it was read in: per-repo requests act there. */
function shownTarget(): { key: string; repo: string } {
  const shownView = read(view)
  if (shownView?.kind !== 'stack') throw new Error('No stack is shown.')
  return { key: shownView.key, repo: shownView.repo }
}

/** `onGitRead` runs once the stack from git is on screen, before the PR host is asked. */
async function refresh(onGitRead?: () => void): Promise<void> {
  const mine = ++latest
  const current = () => mine === latest
  set(loading, true)
  set(readError, null)
  try {
    if (read(listing)) return await loadList(current)
    const target = read(opened)
    const stack = await plugin.request('stack.get', target ?? {})
    if (!current()) return
    if (target === null && stack.kind !== 'stack') {
      // Not on a stack: the list is home.
      set(view, stack)
      set(listing, true)
      return await loadList(current)
    }
    const before = read(view)
    // Switching repo tabs: the repo left keeps its tab's range from what was on screen until it's read again.
    if (before?.kind === 'stack' && stack.kind === 'stack' && before.key === stack.key && before.repo !== stack.repo) {
      update(repoTabs, (tabs) => ({ ...tabs, [before.repo]: repoTab(before.entries) }))
    }
    set(view, stack)
    // Reloading the same stack keeps its PRs on screen until the new ones land; another stack's go.
    const sameStack = before?.kind === 'stack' && stack.kind === 'stack' && before.key === stack.key && before.repo === stack.repo
    if (!sameStack) set(prs, null)
    const sameKey = before?.kind === 'stack' && stack.kind === 'stack' && before.key === stack.key
    if (!sameKey) set(stackStatus, null)
    if (stack.kind === 'stack') await readRepoTabs(stack, current)
    if (!current()) return
    onGitRead?.()
    // Git answers fast; the PR host is a network call, so the stack shows first. A read during a fetch
    // leaves the PRs to the read after it, so a Refresh shows the stack as checking throughout.
    if (stack.kind === 'stack' && fetching === 0) {
      const found = await plugin.request('prs.get', { key: stack.key, repo: stack.repo })
      if (!current()) return
      set(prs, found)
      if (stack.repos.length > 1) await readStackStatus(stack, current)
    }
    // Orca's events reach only the shown workspace, and a closed terminal sends none: ask Orca what
    // happened to the saved agent, and go by git where it can't say.
    const saved = read(agent)
    const ownStack = stack.kind === 'stack' && parseStackBranch(saved?.branches[0] ?? '')?.key === stack.key
    if (saved && saved.state !== 'stopped' && saved.state !== 'closed' && ownStack) {
      const { alive, state } = await plugin.request('agent.alive', { key: stack.key, repo: saved.repo ?? stack.repo, terminalId: saved.terminalId })
      if (current()) reconcileAgent(saved, alive, state, notOnParent(stack, saved.branches).length === 0)
    }
  } catch (error) {
    if (current()) set(readError, message(error))
  } finally {
    if (current() && fetching === 0) set(loading, false)
  }
}

/**
 * The other repos' tabs, on a stack in several repos: git only. One that can't be read keeps its tab
 * without a range rather than failing the stack's read.
 */
async function readRepoTabs(stack: Extract<StackView, { kind: 'stack' }>, current: () => boolean): Promise<void> {
  const tabs: Record<string, RepoTab> = {}
  for (const repo of stack.repos.filter((r) => r !== stack.repo)) {
    try {
      const other = await plugin.request('stack.get', { key: stack.key, repo })
      if (other.kind === 'stack') tabs[repo] = repoTab(other.entries)
    } catch {
      // Its tab shows without a range; the next read tries again.
    }
  }
  if (current()) set(repoTabs, tabs)
}

/** Every repo's PRs for a stack in several repos. One that fails reads as unreadable in each repo, so Close out says why it waits. */
async function readStackStatus(stack: Extract<StackView, { kind: 'stack' }>, current: () => boolean): Promise<void> {
  let status: StackStatus
  try {
    status = await plugin.request('stacks.status', { key: stack.key })
  } catch (error) {
    const unread = { kind: 'unavailable' as const, message: message(error) }
    status = { ...unread, repos: stack.repos.map((repo) => ({ repo, ...unread })) }
  }
  if (current()) set(stackStatus, status)
}

/** The list, from git at once; then each stack's PRs from its host as they land, grouped once all are in. */
async function loadList(current: () => boolean): Promise<void> {
  const stacks = await readList(current)
  if (!stacks) return
  const alongside = readingAlongside
  readingAlongside = null
  let keys = listedKeys(stacks)
  if (alongside) {
    await alongside.done
    if (!current()) return
    // PR counts cover each repo's branches, local or on origin: a stack the fetch left alone reads the same.
    const before = new Map(alongside.stacks.map((s) => [s.key, s]))
    const fetchedAlike = (s: StackSummary) => sameBranches(before.get(s.key), s) && read(statuses)[s.key] !== undefined
    const unchanged = new Set(stacks.filter(fetchedAlike).map((s) => s.key))
    keys = keys.filter((key) => !unchanged.has(key))
    update(statuses, (all) => Object.fromEntries(Object.entries(all).filter(([key]) => unchanged.has(key))))
  } else {
    set(statuses, {})
  }
  await readStatuses(keys, current)
  if (current()) place()
}

/** The keys whose PRs the list reads: recent stacks, and older ones while their fold is open. */
function listedKeys(stacks: StackSummary[]): string[] {
  const { recent, older } = splitByAge(stacks, Date.now())
  return [...recent, ...(read(olderOpen) ? older : [])].map((s) => s.key)
}

const sameBranches = (a: StackSummary | undefined, b: StackSummary) =>
  a !== undefined && a.repos.join() === b.repos.join() && a.branches.join() === b.branches.join()

/** Starts the list's PR reads while origin is fetched; the list read after the fetch picks them up. */
function readAlongsideFetch(): void {
  const stacks = read(stackList)
  if (!read(listing) || !stacks) return
  const mount = mounted
  set(statuses, {})
  readingAlongside = { stacks, done: readStatuses(listedKeys(stacks), () => mount === mounted && read(listing)) }
}

/** The list from git, without its PRs; null when a newer read took over. */
async function readList(current: () => boolean): Promise<StackSummary[] | null> {
  const { stacks, unmatched, noBase } = await plugin.request('stacks.list')
  if (!current()) return null
  set(stackList, stacks)
  set(unmatchedRepos, unmatched)
  set(noBaseRepos, noBase ?? [])
  return stacks
}

/** Git only, no PRs: the stack, or the list when the focused workspace isn't on one. */
async function readGit(): Promise<void> {
  const mine = ++latest
  const current = () => mine === latest
  try {
    const target = read(opened)
    const stack = await plugin.request('stack.get', target ?? {})
    if (!current()) return
    set(view, stack)
    if (target !== null || stack.kind === 'stack') return
    set(listing, true)
    await readList(current)
  } catch {
    // The read after the fetch tries again and shows its error.
  }
}

/** Opens or closes the fold of older stacks; opening it reads their PRs. */
async function toggleOlder(open: boolean): Promise<void> {
  set(olderOpen, open)
  const stacks = read(stackList)
  if (!open || !stacks) return
  const mine = latest
  const unread = splitByAge(stacks, Date.now()).older.filter((s) => !read(statuses)[s.key])
  const current = () => mine === latest
  await readStatuses(unread.map((s) => s.key), current)
  if (current()) place()
}

/** Reads each key's PRs: a host call per repo, so a few at a time, in list order. */
async function readStatuses(keys: string[], current: () => boolean): Promise<void> {
  const queue = [...keys]
  const next = async (): Promise<void> => {
    const key = queue.shift()
    if (key === undefined || !current()) return
    let status: StackStatus
    try {
      status = await plugin.request('stacks.status', { key })
    } catch (error) {
      status = { kind: 'unavailable', message: message(error), repos: [] }
    }
    if (current()) update(statuses, (all) => ({ ...all, [key]: status }))
    return next()
  }
  await Promise.all(Array.from({ length: STATUS_READS_AT_ONCE }, next))
}

/** Groups the list by the PRs read so far, dropping stacks no longer listed. */
function place(): void {
  const listed = new Set((read(stackList) ?? []).map((s) => s.key))
  const all = { ...read(placed), ...read(statuses) }
  set(placed, Object.fromEntries(Object.entries(all).filter(([key]) => listed.has(key))))
}

/** How many stacks' PRs are read from their hosts at once. */
const STATUS_READS_AT_ONCE = 4

/** Opens a stack from the list. It stays open until focus moves to another workspace. */
function openStack(key: string): Promise<void> {
  set(listing, false)
  set(pushAsked, false)
  set(opened, { key })
  set(repoTabs, {})
  set(stackStatus, null)
  set(view, null)
  set(prs, null)
  set(outcome, null)
  set(progress, {})
  set(readError, null)
  set(fetchError, null)
  return refresh()
}

/** Shows the stack in another of its repos. It stays until focus moves; the first visit fetches that repo. */
function chooseRepo(repo: string): Promise<void> {
  const key = shownKey()
  set(opened, { key, repo })
  set(pushAsked, false)
  set(prs, null)
  set(outcome, null)
  set(progress, {})
  set(readError, null)
  set(fetchError, null)
  return fetchedRepos.has(`${key} ${repo}`) ? refresh() : fetchAndRefresh()
}

/** Back to the list of every stack. */
function showList(): Promise<void> {
  set(listing, true)
  set(pushAsked, false)
  set(closeOut, null)
  set(outcome, null)
  set(progress, {})
  set(readError, null)
  return refresh()
}

/**
 * Refresh, and the first look at a workspace: a check pass that fetches from origin, then re-reads.
 * The PRs clear at once, so the stack shows as checking, as on a first look, until the read after the
 * fetch. Other reloads skip the fetch and keep what's on screen until their answer lands.
 */
async function fetchAndRefresh(firstLook = false): Promise<void> {
  const scope = shown
  const mount = mounted
  fetching++
  set(fetchingOrigin, true)
  set(loading, true)
  set(fetchError, null)
  set(prs, null)
  try {
    // A first look reads git before the network, so the stack, or the list when the workspace isn't on
    // one, shows while origin is fetched instead of a stack's layout with nothing in it.
    if (firstLook) await readGit()
    readAlongsideFetch()
    const before = read(view)
    const target = read(opened) ?? (before?.kind === 'stack' ? { key: before.key, repo: before.repo } : {})
    const result = await plugin.request('stack.fetch', target)
    if (!result.ok && shown === scope) set(fetchError, result.message)
  } catch (error) {
    if (shown === scope) set(fetchError, message(error))
  } finally {
    if (mount === mounted && --fetching === 0) set(fetchingOrigin, false)
  }
  if (mount !== mounted) return
  await refresh()
  // Unused when a stack was opened during the fetch: a later list read starts afresh.
  readingAlongside = null
  const after = read(view)
  if (after?.kind === 'stack') fetchedRepos.add(`${after.key} ${after.repo}`)
}

const isVisible = () => (visible ? read(visible) : true)

/** Reads the stack; the first look at a workspace, with the panel in view, fetches first. */
function load(): Promise<void> {
  if (typeof shown === 'string' && !fetched.has(shown) && isVisible()) {
    fetched.add(shown)
    return fetchAndRefresh(true)
  }
  return refresh()
}

/** A focus change clears the last workspace's state; its terminals changing just re-reads. */
function onWorkspaceChanged(id: WorkspaceId): Promise<void> {
  if (id === shown) return refresh()
  // Another workspace: follow its focus again, whatever was opened from the list.
  set(opened, null)
  set(repoTabs, {})
  set(stackStatus, null)
  set(listing, false)
  if (shown !== undefined) {
    set(view, null)
    set(prs, null)
    set(outcome, null)
    set(progress, {})
    set(readError, null)
    set(fetchError, null)
    set(closeOut, null)
    set(pushAsked, false)
  }
  shown = id
  set(busy, running.get(id) ?? null)
  set(agent, read(agents)[String(id)] ?? null)
  return load()
}

/** Runs an action for the shown workspace. If another is focused by the time it ends, it reports nothing. */
async function runFor(action: ActionName, work: () => Promise<Outcome>): Promise<void> {
  const scope = shown
  const shownView = read(view)
  const repo = shownView?.kind === 'stack' ? shownView.repo : undefined
  running.set(scope, action)
  set(busy, action)
  set(outcome, null)
  set(progress, {})
  try {
    const next = await work()
    const handedOff =
      (next.action === 'restack' || next.action === 'update') && next.result.kind === 'conflict' && next.result.agent
        ? { ...next.result.agent, state: 'working' as const, repo }
        : null
    if (shown !== scope) {
      if (handedOff) setAgent(handedOff, scope)
      return
    }
    // The result and the freed buttons land together, once git is read: the PR host's read after it
    // can take seconds, and Push only needs git's answer.
    let settled = false
    const settle = () => {
      if (settled || shown !== scope) return
      settled = true
      showOutcome(next)
      if (handedOff) setAgent(handedOff)
      running.delete(scope)
      set(busy, null)
    }
    await refresh(settle)
    settle()
  } catch (error) {
    if (shown === scope) set(outcome, { action: 'failed', during: action, message: message(error) })
  } finally {
    running.delete(scope)
    if (shown === scope) set(busy, null)
  }
}

const runRetarget = (branch: string) =>
  runFor('retarget', async () => ({ action: 'retarget', result: await plugin.request('pr.retarget', { ...shownTarget(), branch }) }))

const runAction = (action: Exclude<ActionName, 'retarget' | 'fix'>) =>
  runFor(action, async () =>
    action === 'push'
      ? { action, result: await plugin.request('stack.push', { ...shownTarget(), anyway: false }) }
      : { action, result: await plugin.request(action === 'restack' ? 'stack.restack' : 'stack.update', shownTarget()) }
  )

/** Starts Claude Code on the conflict the last Restack or Update hit: the worker redoes it from git and hands it over. */
const resolveConflict = (action: 'restack' | 'update') =>
  runFor(action, async () => ({ action, result: await plugin.request('agent.resolve', { ...shownTarget(), action }) }))

/** Push after it warned that the default branch moved: you chose to push onto the old base. */
const pushAnyway = () =>
  runFor('push', async () => ({ action: 'push', result: await plugin.request('stack.push', { ...shownTarget(), anyway: true }) }))

/**
 * Push after it warned that origin has commits it would drop: you chose to drop them. Reaching that
 * warning means the base check just passed or was skipped, so it isn't asked again.
 */
const pushOverwrite = () =>
  runFor('push', async () => ({
    action: 'push',
    result: await plugin.request('stack.push', { ...shownTarget(), anyway: true, overwrite: true })
  }))

async function runFix(branch: string, fix: Fix): Promise<void> {
  set(fixing, { branch, fix })
  try {
    await runFor('fix', async () => ({ action: 'fix', fix, result: await plugin.request('stack.fix', { ...shownTarget(), branch, fix }) }))
  } finally {
    set(fixing, null)
  }
}

const FIX_WORKING: Record<Fix, string> = {
  'keep-merge': 'Keeping…',
  'undo-merge': 'Undoing…',
  'fold-merge': 'Folding…',
  'take-origin': 'Taking…'
}
/** A fix button's label: what it does, or that it's doing it. */
const fixLabel = (actions: Actions, branch: string, fix: Fix, label: string) =>
  actions.busy === 'fix' && actions.fixing?.branch === branch && actions.fixing.fix === fix ? FIX_WORKING[fix] : label

/**
 * Waits `ms`; zero doesn't wait at all, so a run with no pacing stays one continuous turn. The worker
 * keeps the time: Orca runs this panel hidden, where timers fire about a second late (a 60 ms one took
 * 922 ms), while the worker's answer lands at once. A local timer only when the worker can't answer.
 */
function pause(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return plugin.request('pace.wait', { ms }).then(
    () => undefined,
    () => new Promise((resolve) => setTimeout(resolve, ms))
  )
}

/**
 * The check as the worker reports it, step by step, and whether it has answered. The checklist plays
 * from this at its own pace, since reports can land late or all at once.
 */
let checkFeed: { steps: CheckStep[]; answered: boolean } = { steps: [], answered: true }
/** Wakes the checklist's playback when the feed changes. */
let wakePlayback = () => {}

function feedCheck(next: { steps: CheckStep[]; answered: boolean }): void {
  checkFeed = next
  wakePlayback()
}

const feedChanged = () => new Promise<void>((resolve) => (wakePlayback = resolve))
const ended = (step: CheckStep) => step.state === 'done' || step.state === 'failed'

/**
 * Plays the check's steps one at a time: each spins at least `checkSpinMs`, or until the worker says it
 * ended, then settles to ✓ or !. Stops once `open()` is false.
 */
async function playChecklist(open: () => boolean): Promise<void> {
  const show = (settled: number, spinning: boolean) => {
    if (open()) set(closeOut, { phase: 'checking', steps: playback(checkFeed.steps, settled, spinning) })
  }
  for (let at = 0; open(); at++) {
    while (at >= checkFeed.steps.length && !checkFeed.answered) await feedChanged()
    if (at >= checkFeed.steps.length) return
    show(at, true)
    const spun = pause(timing.checkSpinMs)
    while (!ended(checkFeed.steps[at]) && !checkFeed.answered) await feedChanged()
    await spun
    show(at + 1, false)
    await pause(timing.checkGapMs)
  }
}

/**
 * Opens Close out, or with `forget` Forget: fetches every repo with the stack's key and shows what would
 * happen. Changes nothing.
 */
async function openCloseOut(mode: 'close-out' | 'forget' = 'close-out'): Promise<void> {
  const scope = shown
  const key = shownKey()
  const forget = mode === 'forget'
  // Hold the stack by its key: Close out moves this workspace off its branch, which changes what focus says.
  set(opened, shownTarget())
  set(closeOut, { phase: 'checking', steps: [], forget })
  const open = () => shown === scope && read(closeOut)?.phase === 'checking'

  feedCheck({ steps: [], answered: false })
  const answer = plugin.request('closeout.check', forget ? { key, mode } : { key })
  // Settle the feed either way, so the playback never waits on an answer that won't come.
  answer.then(
    (check) => feedCheck({ steps: check.steps, answered: true }),
    () => feedCheck({ ...checkFeed, answered: true })
  )
  const played = playChecklist(open)
  let check: CloseOutCheck
  try {
    check = await answer
  } catch (error) {
    if (open()) set(closeOut, { phase: 'failed', message: message(error), forget })
    return
  }
  await played
  await pause(timing.checkHoldMs)
  if (!open()) return
  // Forget removes the workspaces unless unticked: the stack is someone else's, so nothing of it should stay.
  // Only Orca's CLI can remove one, so that waits on the orcaCli setting.
  set(closeOut, { phase: 'ready', check, run: null, optIn: {}, remove: forget && check.cli, stepsOpen: {}, forget })
}

/** One row of the run: the record its state goes in, its key there, its repo, and the request that does it. */
type RunTask = { rows: Record<string, RowRun>; key: string; repo: string; request: () => Promise<CliResult | DeleteResult> }

/**
 * Runs Close out one row at a time, so each shows where it stands: step 1 marks each workspace
 * Completed, step 2 moves each checkout off its branch, step 3 deletes each copy of a branch the review
 * said would go. Each row spins at least `rowSpinMs`, so a quick one still reads as done, not skipped;
 * a finished step folds `foldDelayMs` later. A failure stops the run there; running again skips the
 * rows already done.
 */
async function runCloseOut(): Promise<void> {
  const state = read(closeOut)
  if (state?.phase !== 'ready' || state.check.view.kind !== 'plan') return
  const plan = state.check.view
  const scope = shown
  const workspaces: Record<string, RowRun> = { ...state.run?.workspaces }
  const releases: Record<string, RowRun> = { ...state.run?.releases }
  const copies: Record<string, RowRun> = { ...state.run?.copies }
  const folded = [...(state.run?.folded ?? [])]
  const removed = [...(state.run?.removed ?? [])]
  const restores = [...(state.run?.restores ?? [])]
  const show = (status: CloseOutRun['status']) => {
    const current = read(closeOut)
    if (shown !== scope || current?.phase !== 'ready') return
    const run = { status, workspaces: { ...workspaces }, releases: { ...releases }, copies: { ...copies }, folded: [...folded], removed: [...removed], restores: [...restores] }
    set(closeOut, { ...current, run })
  }
  const attempt = async <T,>(request: () => Promise<T>): Promise<T | { ok: false; message: string }> => {
    try {
      return await request()
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  }

  const tasks: Record<StepNumber, RunTask[]> = {
    1: plan.workspaces
      .filter((w) => w.action === 'complete')
      .map((w) => ({
        rows: workspaces,
        key: w.path,
        repo: w.repo,
        request: () => plugin.request('closeout.complete', { key: plan.key, path: w.path })
      })),
    2: plan.releases
      .filter((r) => r.action === 'release')
      .map((r) => ({
        rows: releases,
        key: releaseKey(r),
        repo: r.repo,
        request: async () => {
          const how = removes(r, state.remove) ? 'remove' : 'detach'
          const result = await plugin.request('closeout.release', {
            key: plan.key,
            repo: r.repo,
            path: r.path,
            how,
            ...(plan.mode && { mode: plan.mode })
          })
          if (result.ok && how === 'remove') removed.push(releaseKey(r))
          return result
        }
      })),
    3: plan.branches.flatMap((b) => {
      const optIn = !!state.optIn[optKey(b)]
      return (['local', 'origin'] as const).flatMap((side) => {
        const copy = b[side]
        const deletes = copy.action === 'delete' || (copy.action === 'opt-in' && optIn)
        if (!deletes) return []
        const input = { key: plan.key, repo: b.repo, branch: b.branch, side, tip: copy.tip, optIn, ...(plan.mode && { mode: plan.mode }) }
        return [{ rows: copies, key: copyKey(b, side), repo: b.repo, request: () => plugin.request('closeout.delete', input) }]
      })
    })
  }

  for (const step of STEPS) {
    for (const task of tasks[step]) {
      if (task.rows[task.key] === 'done') continue
      task.rows[task.key] = 'running'
      show('running')
      const [result] = await Promise.all([attempt(task.request), pause(timing.rowSpinMs)])
      if (!result.ok) {
        task.rows[task.key] = { failed: result.message }
        show('stopped')
        return
      }
      task.rows[task.key] = 'done'
      if ('restore' in result && result.restore) restores.push({ repo: task.repo, command: result.restore })
    }
    // A step that keeps something stays open to say why, so only a clean one waits to fold.
    const folds = tasks[step].length > 0 && !stepKeeps(plan, step, state.optIn)
    if (folds && !folded.includes(step)) {
      show('running')
      await pause(timing.foldDelayMs)
      folded.push(step)
    }
  }
  show('done')
  // Nothing of the stack is left, so neither is a claim about it.
  const finished = read(closeOut)
  if (finished?.phase === 'ready' && closedOutCompletely(plan, finished.run, finished.optIn)) setClaim(plan.key, null)
}

/**
 * Retry after a stop: check again first, since what stopped it may have changed things (a push, a new
 * PR), then carry on. Rows already done stay done; copies deleted before now read as gone.
 */
async function retryCloseOut(): Promise<void> {
  const before = read(closeOut)
  if (before?.phase !== 'ready' || !before.run) return
  const { run, optIn, remove, stepsOpen, forget } = before
  set(closeOut, { ...before, run: { ...run, status: 'running' } })
  const scope = shown
  const key = before.check.view.kind === 'plan' ? before.check.view.key : shownKey()
  let check: CloseOutCheck
  try {
    check = await plugin.request('closeout.check', forget ? { key, mode: 'forget' } : { key })
  } catch (error) {
    if (shown === scope) set(closeOut, { phase: 'failed', message: message(error), forget })
    return
  }
  if (shown !== scope || !read(closeOut)) return
  set(closeOut, { phase: 'ready', check, run, optIn, remove: remove && check.cli, stepsOpen, forget })
  await runCloseOut()
}

/** Ticks or unticks deleting a declined branch anyway. */
function setOptIn(key: string, on: boolean): void {
  const current = read(closeOut)
  if (current?.phase !== 'ready' || current.run) return
  set(closeOut, { ...current, optIn: { ...current.optIn, [key]: on } })
}

/** Asks to confirm Delete anyway for a branch (`optKey`), or cancels with null; only once Close out is done. */
function setConfirming(key: string | null): void {
  const current = read(closeOut)
  if (current?.phase !== 'ready' || current.run?.status !== 'done') return
  set(closeOut, { ...current, confirming: key ?? undefined })
}

/**
 * Deletes a branch's local copy that Close out kept for commits the PR didn't merge, after the person
 * confirmed. The worker re-checks it's still that copy, at that tip; its row reads deleted, or failed with why.
 */
async function deleteAnyway(b: BranchPlan): Promise<void> {
  const before = read(closeOut)
  const copy = b.local
  if (before?.phase !== 'ready' || before.run?.status !== 'done' || copy.action !== 'keep') return
  if (copy.reason !== 'not-in-pr' && copy.reason !== 'not-on-origin') return
  const key = copyKey(b, 'local')
  const scope = shown
  const update = (row: RowRun, restore?: string | null) => {
    const current = read(closeOut)
    if (shown !== scope || current?.phase !== 'ready' || !current.run) return
    const restores = restore ? [...current.run.restores, { repo: b.repo, command: restore }] : current.run.restores
    set(closeOut, { ...current, confirming: undefined, run: { ...current.run, copies: { ...current.run.copies, [key]: row }, restores } })
  }
  update('running')
  const stackKey = before.check.view.kind === 'plan' ? before.check.view.key : shownKey()
  const mode = before.check.view.kind === 'plan' ? before.check.view.mode : undefined
  const input = { key: stackKey, repo: b.repo, branch: b.branch, side: 'local' as const, tip: copy.tip, optIn: false, anyway: true, ...(mode && { mode }) }
  let result: DeleteResult
  try {
    result = await plugin.request('closeout.delete', input)
  } catch (error) {
    result = { ok: false, message: message(error) }
  }
  update(result.ok ? 'done' : { failed: result.message }, result.ok ? result.restore : null)
}

/** Ticks or unticks removing workspaces instead of detaching them: before the run, or after it stopped. */
function setRemove(on: boolean): void {
  const current = read(closeOut)
  if (current?.phase !== 'ready' || (current.run && current.run.status !== 'stopped')) return
  set(closeOut, { ...current, remove: on })
}

/** Opens or folds one of Close out's steps; the person's choice wins over folding on its own. */
function setStepOpen(step: StepNumber, open: boolean): void {
  const current = read(closeOut)
  if (current?.phase !== 'ready') return
  set(closeOut, { ...current, stepsOpen: { ...current.stepsOpen, [step]: open } })
}

/** Back to the stack, re-read for what fetching or closing out changed. */
function backToStack(): Promise<void> {
  set(closeOut, null)
  return refresh()
}

export function setup(ctx: PanelContext): void {
  visible = ctx.visible
  wasVisible = read(ctx.visible)
  shown = undefined
  fetched = new Set()
  fetchedRepos = new Set()
  running = new Map()
  latest = 0
  fetching = 0
  readingAlongside = null
  mounted++
  set(fetchingOrigin, false)
  polling = false
  pollingCi = false
  const poll = setInterval(() => void pollAgent(), timing.agentPollMs)
  const ciPoll = setInterval(() => void pollCi(), timing.ciPollMs)
  ctx.signal.addEventListener('abort', () => {
    clearTimeout(quietTimer)
    clearInterval(poll)
    clearInterval(ciPoll)
  })
  void refresh()
  if (read(atlassianOpen)) void openAtlassian()
  // Orca sends the current workspace to each new subscriber first.
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => void onWorkspaceChanged(context?.workspaceId ?? null)))
  ctx.subscriptions.push(
    plugin.on('stack.progress', (event) => {
      // While only another workspace's action runs, its progress isn't this one's.
      if (running.size && !running.has(shown)) return
      update(progress, (all) => ({ ...all, [event.branch]: event }))
    })
  )
  ctx.subscriptions.push(
    plugin.on('closeout.progress', (step) => {
      if (checkFeed.answered) return
      feedCheck({ steps: upsertStep(checkFeed.steps, step), answered: false })
    })
  )
  ctx.subscriptions.push(
    on('agent.status.changed', (event) => {
      const current = read(agent)
      if (!current || event.terminalId !== current.terminalId) return
      if (event.state === 'done') {
        void checkAgentWork(current)
        return
      }
      if (event.state !== 'working') {
        setAgent({ ...current, state: 'waiting', note: undefined })
        return
      }
      // Working again after its rebase landed: whether it's restacked is git's call, not this event's.
      const landed = current.state === 'restacked' || current.state === 'finished'
      setAgent({ ...current, state: landed ? 'restacked' : 'working', note: undefined })
    })
  )
}

const NONE_TEXT = {
  'no-workspace': { title: 'No workspace focused', description: 'Focus a workspace to see its stack.' },
  'not-local': { title: 'Workspace is on another host', description: 'Only workspaces on this machine are read.' },
  unresolved: { title: "Can't find this workspace's folder", description: "Orca's workspace list didn't name it." },
  missing: { title: "This workspace's folder is gone", description: 'Orca still lists it, but its folder was deleted. Remove the workspace in Orca.' },
  detached: { title: 'Detached HEAD', description: 'Check out a branch to see its stack.' },
  'not-a-repo': { title: 'Not a Git repository', description: 'This workspace has no Git branch to read.' }
} as const

/** Why the PRs aren't shown, as the line under the cards. */
function prUnavailableText(prs: Extract<PrsView, { kind: 'unavailable' }>): string {
  if (prs.reason === 'no-host') return `PRs: this repo's origin is not on ${KNOWN_HOSTS}.`
  if (prs.reason === 'cli-missing') return 'PRs: gh not found (install the GitHub CLI and run gh auth login).'
  if (prs.reason === 'signed-out') return `PRs: Bitbucket isn't connected.`
  return prs.host ? `PRs: ${prs.host} lookup failed.` : 'PRs: lookup failed.'
}

function Warnings({
  entries,
  defaultBranch,
  prs,
  actions
}: {
  entries: StackEntry[]
  defaultBranch: string | null
  prs: PrsView | null
  actions: Actions
}) {
  const elsewhere = entries.filter((e) => e.worktree)
  const byBranch = prs?.kind === 'ok' ? prs.byBranch : {}
  const missing = entries.filter((e) => parentLost(e, byBranch[e.branch]))
  const mistargeted = entries.filter((e) => wrongTarget(e, entries, byBranch))
  const mergedIn = entries.filter((e) => e.mergedInto)
  const folds = entries.filter((e) => foldable(e, byBranch[e.branch]))
  return (
    <Stack gap="sm">
      {folds.map((e) => (
        <Callout key={`fold:${e.branch}`} tone="warning" title={`${e.branch}'s PR merged into ${e.parent}, which doesn't have it`}>
          <Stack gap="xs">
            <Text size="sm">
              {`PR #${byBranch[e.branch].id} merged into ${e.parent}, but origin's ${e.parent} was pushed over since. Fold puts ${e.branch} back into ${e.parent} and drops it from the stack, so the branches above sit on ${e.parent}.`}
            </Text>
            <Row>
              <Button size="sm" variant="outline" disabled={!isIdle(actions)} onPress={() => actions.onFix?.(e.branch, 'fold-merge')}>
                {fixLabel(actions, e.branch, 'fold-merge', `Fold into ${e.parent}`)}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ))}
      {mergedIn.map((e) => (
        <MergedIntoCallout
          key={e.branch}
          branch={e.branch}
          into={e.mergedInto!}
          defaultBranch={defaultBranch ?? 'the default branch'}
          disabled={!isIdle(actions)}
          onFix={actions.onFix}
          keepLabel={fixLabel(actions, e.branch, 'keep-merge', `Keep in ${e.mergedInto}`)}
          undoLabel={fixLabel(actions, e.branch, 'undo-merge', 'Undo the merge')}
        />
      ))}
      {mistargeted.length > 0 && (
        <Callout tone="warning" title="PR targets the wrong branch">
          <Text size="sm">
            {mistargeted
              .map((e) => `${e.branch}: PR #${byBranch[e.branch].id} → ${byBranch[e.branch].destination}, should be ${e.parent}`)
              .join('. ')}
          </Text>
        </Callout>
      )}
      {elsewhere.length > 0 &&
        // A finished stack offers Close out, not Restack, and Close out moves these checkouts itself.
        (closable(entries, prs) ? (
          <Callout tone="neutral" title="Checked out in other workspaces">
            <Text size="sm">{`${elsewhere.map((e) => `${e.branch} (${e.worktree})`).join(', ')}. Close out moves them off their branches first.`}</Text>
          </Callout>
        ) : (
          <Callout tone="warning" title="Checked out in another worktree">
            <Text size="sm">{`${elsewhere.map((e) => `${e.branch} (${e.worktree})`).join(', ')}. Restacking would skip ${elsewhere.length === 1 ? 'it' : 'them'}.`}</Text>
          </Callout>
        ))}
      {missing.length > 0 && (
        <Callout tone="warning" title="No parent found">
          <Text size="sm">
            {missing.map((e) => e.branch).join(', ')}: the branch below is gone and not merged, so its parent is
            unknown.
          </Text>
        </Callout>
      )}
    </Stack>
  )
}

/** A PR merged into its parent branch: the two ways on, each one button. */
function MergedIntoCallout({
  branch,
  into,
  defaultBranch,
  disabled,
  onFix,
  keepLabel,
  undoLabel
}: {
  branch: string
  into: string
  defaultBranch: string
  disabled: boolean
  onFix?: (branch: string, fix: Fix) => unknown
  keepLabel: string
  undoLabel: string
}) {
  return (
    <Callout tone="warning" title={`${branch} was merged into ${into}`}>
      <Stack gap="xs">
        <Text size="sm">
          {`Its PR merged into ${into} on origin, not ${defaultBranch}. Keep it: ${into} carries both, ${branch} leaves the stack, and the branches above move onto ${into}. Undo it: origin's ${into} goes back to before the merge and ${branch} is pushed again, so you open a new PR for it.`}
        </Text>
        <Row gap="xs" wrap>
          <Button size="sm" variant="outline" disabled={disabled} onPress={() => onFix?.(branch, 'keep-merge')}>
            {keepLabel}
          </Button>
          <Button size="sm" variant="outline" disabled={disabled} onPress={() => onFix?.(branch, 'undo-merge')}>
            {undoLabel}
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

/** Git can change while the panel is hidden (a commit in a terminal), so reload when it's shown again. */
function refreshWhenShown(): void {
  if (!visible) return
  const now = read(visible)
  // Atoms can't be set while rendering: load after this render.
  if (now && !wasVisible) queueMicrotask(() => void load())
  wasVisible = now
}

export default function Panel() {
  refreshWhenShown()
  return (
    <PanelView
      current={read(view)}
      list={read(listing) ? { stacks: read(stackList), statuses: read(statuses), placed: read(placed), olderOpen: read(olderOpen), unmatched: read(unmatchedRepos), noBase: read(noBaseRepos) } : null}
      onToggleOlder={toggleOlder}
      onOpenStack={openStack}
      onShowList={showList}
      repoTabs={read(repoTabs)}
      onChooseRepo={chooseRepo}
      deciding={read(view) === null && read(opened) === null && !read(listing)}
      readError={read(readError)}
      fetchError={read(fetchError)}
      progress={read(progress)}
      prs={read(prs)}
      stackStatus={read(stackStatus)}
      loading={read(loading)}
      fetching={read(fetchingOrigin)}
      busy={read(busy)}
      outcome={read(outcome)}
      claims={read(claims)}
      onClaim={setClaim}
      onRefresh={refreshAndCheck}
      onRestack={() => runAction('restack')}
      onResolveConflict={resolveConflict}
      onPush={push}
      pushAsked={read(pushAsked)}
      onConfirmPush={confirmPush}
      onCancelPush={() => set(pushAsked, false)}
      onPushAnyway={pushAnyway}
      onPushOverwrite={pushOverwrite}
      onFix={runFix}
      fixing={read(fixing)}
      onUpdate={() => runAction('update')}
      agent={read(agent)}
      onOpenAgent={openAgent}
      onDismissAgent={dismissAgent}
      onRetarget={runRetarget}
      onDismissOutcome={dismissOutcome}
      onCloseAgent={closeAgent}
      onCheckAgent={checkStack}
      closeOut={read(closeOut)}
      onCloseOut={() => openCloseOut()}
      onForget={() => openCloseOut('forget')}
      bitbucket={read(bitbucketForm)}
      onBitbucketField={(field, value) => update(bitbucketForm, (form) => ({ ...form, [field]: value }))}
      onDisconnectBitbucket={disconnectBitbucket}
      atlassianPage={read(atlassianPage)}
      jira={{ team: read(savedJiraTeam), ...read(jiraDraft) }}
      onJiraField={(draft) => update(jiraDraft, (field) => ({ ...field, draft }))}
      onSaveAtlassian={saveAtlassian}
      onOpenAtlassian={openAtlassian}
      onCloseAtlassian={closeAtlassian}
      onReplaceToken={() => update(atlassianPage, (page) => page && { ...page, replacing: true })}
      closeOutActions={{
        onBack: backToStack,
        onShowList: showList,
        onRun: runCloseOut,
        onRetryRun: retryCloseOut,
        onOptIn: setOptIn,
        onRemove: setRemove,
        onStepOpen: setStepOpen,
        onConfirmAnyway: setConfirming,
        onDeleteAnyway: deleteAnyway
      }}
    />
  )
}

type Actions = {
  busy: ActionName | null
  outcome: Outcome | null
  /** Whose each shared stack is, as the person said; keyed by stack. */
  claims?: Claims
  onClaim?: (key: string, claim: Claims[string] | null) => unknown
  /** Opens Forget, on a stack that isn't yours. */
  onForget?: () => unknown
  /** Push is waiting for Push anyway or Cancel, on a stack that isn't yours. */
  pushAsked?: boolean
  onConfirmPush?: () => unknown
  onCancelPush?: () => unknown
  onRestack: () => unknown
  /** Hands the last Restack's or Update's conflict to Claude Code, when the setting asks first. */
  onResolveConflict?: (action: 'restack' | 'update') => unknown
  onPush: () => unknown
  /** Pushes without checking whether the default branch moved; offered once Push has warned. */
  onPushAnyway?: () => unknown
  /** Pushes over commits only origin has; offered once Push has held for them. */
  onPushOverwrite?: () => unknown
  /** Keeps or undoes a PR merged into its parent, or takes origin's copy of a branch. */
  onFix?: (branch: string, fix: Fix) => unknown
  /** The fix on its way, if any. */
  fixing?: { branch: string; fix: Fix } | null
  onUpdate: () => unknown
  /** A check pass is fetching from origin: Update waits for it. */
  fetching?: boolean
  /** Claude Code resolving a conflict, if it is. Actions wait until it's done. */
  agent?: AgentState | null
  onOpenAgent?: (terminalId: string) => unknown
  onDismissAgent?: () => unknown
  onRetarget?: (branch: string) => unknown
  onDismissOutcome?: () => unknown
  onCloseAgent?: (terminalId: string) => unknown
  /** Re-reads the stack and ends Claude Code's callout if its branches sit on their parents. */
  onCheckAgent?: () => unknown
  /** Opens Close out, once every PR here is merged or declined. */
  onCloseOut?: () => unknown
  /** Every repo's PRs, on a stack in several repos; null while they're on their way. */
  stackStatus?: StackStatus | null
  /** Connect Bitbucket's form, on the Bitbucket page. */
  bitbucket?: BitbucketForm
  onBitbucketField?: (field: 'email' | 'token', value: string) => unknown
  onDisconnectBitbucket?: () => unknown
  /** The Atlassian page, when it's open; it takes the place of the stack or the list. */
  atlassianPage?: AtlassianPageState | null
  /** The Jira field on the Atlassian page. */
  jira?: JiraField
  onJiraField?: (draft: string) => unknown
  /** The Atlassian page's one Save: the Jira team, and Bitbucket's form when it's open. */
  onSaveAtlassian?: () => unknown
  onOpenAtlassian?: () => unknown
  onCloseAtlassian?: () => unknown
  onReplaceToken?: () => unknown
}

/** The branches not on their parent yet; all of them when there's no stack to look at. */
function notOnParent(stack: StackView | null, branches: string[]): string[] {
  if (stack?.kind !== 'stack') return branches
  return branches.filter((branch) => {
    const entry = stack.entries.find((e) => e.branch === branch)
    const onParent = !!entry && (entry.behind ?? 0) === 0 && entry.parentReason !== 'missing'
    return !onParent
  })
}

/** Orca said Claude Code is done: finished only if its branches really sit on their parents now. */
async function checkAgentWork(current: AgentState): Promise<void> {
  await refresh()
  const landed = notOnParent(read(view), current.branches).length === 0
  set(progress, {})
  setAgent({ ...current, state: landed ? 'finished' : 'stopped', note: undefined })
}

/** A saved agent after a reload: a closed terminal never reports back, and one done while away already did. */
function reconcileAgent(saved: AgentState, alive: boolean, orcaState: string | undefined, landed: boolean): void {
  if (!alive) {
    if (landed) set(progress, {})
    setAgent({ ...saved, state: landed ? 'closed' : 'stopped', note: undefined })
    return
  }
  if (orcaState === 'done' && saved.state !== 'finished') {
    set(progress, {})
    setAgent({ ...saved, state: landed ? 'finished' : 'stopped', note: undefined })
    return
  }
  const needsYou = orcaState === 'waiting' || orcaState === 'blocked'
  if (needsYou && saved.state === 'working') setAgent({ ...saved, state: 'waiting', note: undefined })
}

/** What git says about the agent's work: the branches still off their parent, and whether the tree is clean. */
async function readAgentWork(current: AgentState): Promise<{ notYet: string[]; clean: boolean }> {
  // The agent's own stack, whichever one the panel shows.
  const key = parseStackBranch(current.branches[0] ?? '')?.key
  const stack = await plugin.request('stack.get', key === undefined ? {} : { key, repo: current.repo })
  const notYet = notOnParent(stack, current.branches)
  if (notYet.length) return { notYet, clean: true }
  // Never call it clean without a stack to look at.
  if (stack.kind !== 'stack') return { notYet, clean: false }
  const { clean } = await plugin.request('repo.clean', { key: stack.key, repo: stack.repo })
  return { notYet, clean }
}

/** Moves a working agent to restacked when git says its rebase landed, and a restacked one back when it no longer does. */
function applyAgentWork(current: AgentState, work: { notYet: string[]; clean: boolean }): void {
  const landed = !work.notYet.length && work.clean
  if (landed && current.state === 'working') {
    set(progress, {})
    setAgent({ ...current, state: 'restacked', note: undefined })
  }
  if (!landed && current.state === 'restacked') setAgent({ ...current, state: 'working', note: undefined })
}

/** A check you asked for (Check stack, Refresh) that came up short says why, instead of leaving the button looking dead. */
function noteAgentWork(current: AgentState, work: { notYet: string[]; clean: boolean }): void {
  if (current.state !== 'working') return
  let note: string | undefined
  if (work.notYet.length) note = `Not on its parent yet: ${work.notYet.join(', ')}.`
  else if (!work.clean) note = 'A rebase or uncommitted changes are still in progress.'
  if (note) setAgent({ ...current, note })
}

/** Check stack, and Refresh: a stopped agent whose stack has since landed finished (Orca already said done); others go by git. */
async function recheckAgent(): Promise<void> {
  const current = read(agent)
  if (!current) return
  if (current.state === 'stopped') {
    if (notOnParent(read(view), current.branches).length === 0) {
      set(progress, {})
      setAgent({ ...current, state: 'finished' })
    }
    return
  }
  if (current.state !== 'working' && current.state !== 'restacked') return
  const scope = shown
  const work = await readAgentWork(current)
  if (!sameAgent(scope, current)) return
  applyAgentWork(current, work)
  noteAgentWork(current, work)
}

/** The workspace and agent a git read started with are still the ones shown, in the same state. */
function sameAgent(scope: WorkspaceId | undefined, current: AgentState): boolean {
  const now = read(agent)
  return shown === scope && now?.terminalId === current.terminalId && now.state === current.state
}

async function checkStack(): Promise<void> {
  await refresh()
  await recheckAgent()
}

async function refreshAndCheck(): Promise<void> {
  await fetchAndRefresh()
  await recheckAgent()
}

/**
 * Orca can miss the end of Claude Code's turn (it drops status from a pane it hasn't drawn yet), so
 * git is watched too, both ways: a landed rebase frees Push, and a new rebase or edit takes it back.
 */
async function pollAgent(): Promise<void> {
  const current = read(agent)
  const watching = current?.state === 'working' || current?.state === 'restacked'
  if (!current || !watching || polling || read(busy) !== null) return
  polling = true
  const scope = shown
  try {
    const work = await readAgentWork(current)
    if (!sameAgent(scope, current)) return
    applyAgentWork(current, work)
    if (read(agent)?.state !== current.state) await refresh()
  } catch {
    // The next tick tries again; the panel's own reads show any error.
  } finally {
    polling = false
  }
}

/** A running build finishes on the host with nothing here to say so: read the PRs again until it does. */
async function pollCi(): Promise<void> {
  const current = read(prs)
  const running = current?.kind === 'ok' && Object.values(current.byBranch).some((pr) => pr.ci?.rollup === 'INPROGRESS')
  const idle = !read(loading) && read(busy) === null && !read(listing)
  if (!running || !idle || pollingCi || !isVisible()) return
  pollingCi = true
  const mine = latest
  try {
    const found = await plugin.request('prs.get', shownTarget())
    // A refresh since then has newer PRs, or another stack's; a fetch since then has a check pass on.
    if (mine === latest && fetching === 0) set(prs, found)
  } catch {
    // The next tick tries again; Refresh shows any error.
  } finally {
    pollingCi = false
  }
}

/** Records a workspace's Claude Code, the shown one's by default, and shows it if that workspace is shown. */
function setAgent(next: AgentState | null, scope: WorkspaceId | undefined = shown): void {
  const key = String(scope)
  update(agents, (all) => {
    const { [key]: _, ...others } = all
    return next ? { ...others, [key]: next } : others
  })
  if (scope === shown) set(agent, next)
}

function dismissAgent(): void {
  setAgent(null)
  set(progress, {})
}

async function openExternal(url: string): Promise<void> {
  await host.call('shell.openExternal', { url })
}

/** Shows Connect's or Disconnect's steps on the Atlassian page in place of the account; undefined puts the account back. */
const showSteps = (steps: CheckStep[] | undefined) => update(atlassianPage, (page) => page && { ...page, steps })

/** Connect's two steps. The worker does both in one request; the second is paced so each reads as it happens. */
const connectSteps = (check: CheckStep['state'], save: CheckStep['state'], why?: string): CheckStep[] => [
  { id: 'check', label: 'Check the token with Bitbucket', state: check, ...(why && { message: why }) },
  { id: 'save', label: "Save it in Orca's encrypted secrets", state: save }
]

/**
 * Sends the form to the worker, which saves it once Bitbucket takes it. The form steps aside for the
 * steps, each spinning a moment at least, then the page shows Connected, or the form again with why.
 */
async function connectBitbucket(): Promise<void> {
  const { email, token, connecting } = read(bitbucketForm)
  if (connecting || !email.trim() || !token.trim()) return
  set(bitbucketForm, { email, token: '', connecting: true, error: null })
  showSteps(connectSteps('running', 'waiting'))
  const [error] = await Promise.all([
    plugin.request('bitbucket.connect', { email, token }).then(
      (result) => (result.ok ? null : result.message),
      (failure) => message(failure)
    ),
    pause(timing.connectSpinMs)
  ])
  if (error === null) {
    showSteps(connectSteps('done', 'running'))
    await pause(timing.rowSpinMs)
    showSteps(connectSteps('done', 'done'))
  } else {
    showSteps(connectSteps('failed', 'waiting', error))
  }
  await pause(timing.connectHoldMs)
  update(bitbucketForm, (form) => ({ ...form, connecting: false, error }))
  if (error === null) await readBitbucketStatus()
  else showSteps(undefined)
}

/** Removes the saved token, as a step, then says so above the form it brings back. */
async function disconnectBitbucket(): Promise<void> {
  const step = (state: CheckStep['state'], why?: string): CheckStep[] => [{ id: 'remove', label: 'Remove the saved token', state, ...(why && { message: why }) }]
  showSteps(step('running'))
  const [failed] = await Promise.all([
    plugin.request('bitbucket.disconnect').then(
      () => null,
      (failure) => message(failure)
    ),
    pause(timing.connectSpinMs)
  ])
  showSteps(step(failed ? 'failed' : 'done', failed ?? undefined))
  await pause(timing.connectHoldMs)
  await readBitbucketStatus()
  if (failed) update(bitbucketForm, (form) => ({ ...form, error: failed }))
  else update(atlassianPage, (page) => page && { ...page, notice: "The saved token was removed from Orca's secrets. Connect again any time below." })
}

/** Opens the Atlassian page and asks Bitbucket where the account stands. */
async function openAtlassian(): Promise<void> {
  update(bitbucketForm, (form) => ({ ...form, error: null }))
  set(jiraDraft, { draft: null, error: null })
  set(atlassianOpen, true)
  set(atlassianPage, { status: null, replacing: false })
  await readBitbucketStatus()
}

async function readBitbucketStatus(): Promise<void> {
  let next: Pick<AtlassianPageState, 'status' | 'error'>
  try {
    next = { status: await plugin.request('bitbucket.status') }
  } catch (failure) {
    next = { status: null, error: message(failure) }
  }
  // Closed while Bitbucket answered: leave it closed.
  if (read(atlassianPage)) set(atlassianPage, { ...next, replacing: false })
}

/** Saves the Jira field as a Cloud team, or says why it can't. */
function saveJiraTeam(): void {
  const { draft } = read(jiraDraft)
  const team = jiraTeam(draft ?? read(savedJiraTeam))
  if (team === null) {
    update(jiraDraft, (field) => ({ ...field, error: 'Only Jira Cloud sites (<team>.atlassian.net) can be linked.' }))
    return
  }
  set(savedJiraTeam, team)
  set(jiraDraft, { draft: null, error: null })
}

/** Whether the page shows Bitbucket's form: nothing saved yet, a token Bitbucket refused, or Replace token. */
const bitbucketFormOpen = (page: AtlassianPageState | null) =>
  !!page && (page.replacing || page.status?.state === 'signed-out' || page.status?.state === 'rejected')

/**
 * The Atlassian page's one Save: the Jira team when it changed (local, at once), then Bitbucket's email and
 * token when its form is open and filled in (checked with Bitbucket first). Each section says what failed.
 */
async function saveAtlassian(): Promise<void> {
  if (read(jiraDraft).draft !== null) saveJiraTeam()
  if (!bitbucketFormOpen(read(atlassianPage))) return
  const { email, token, connecting } = read(bitbucketForm)
  if (connecting || (!email.trim() && !token.trim())) return
  if (!email.trim() || !token.trim()) {
    update(bitbucketForm, (form) => ({ ...form, error: 'Enter both your Atlassian email and an API token to connect Bitbucket.' }))
    return
  }
  await connectBitbucket()
}

/** Back to what was on screen, read again: connecting or disconnecting changes what its PRs say, and the Jira team its link. */
async function closeAtlassian(): Promise<void> {
  set(atlassianOpen, false)
  set(atlassianPage, null)
  await refresh()
}

/** Ends Claude Code's session: it waits at its prompt once done, so its terminal stays open otherwise. */
async function closeAgent(terminalId: string): Promise<void> {
  await plugin.request('agent.close', { terminalId })
  if (read(agent)?.terminalId === terminalId) dismissAgent()
}

async function openAgent(terminalId: string): Promise<void> {
  await plugin.request('agent.focus', { terminalId })
}

const AGENT_TEXT = {
  working: {
    title: 'Claude Code is resolving the conflict',
    text: (b: string) => `It's redoing the rebase for ${b} in a new terminal. It won't push; when it's done, check the stack, then Push.`
  },
  waiting: {
    title: 'Claude Code needs you',
    text: (b: string) => `It stopped to ask about ${b}. Answer it in its terminal.`
  },
  stopped: {
    title: "Claude Code stopped, but the stack isn't restacked yet",
    text: (b: string) => `${b} still isn't on its parent. Check its terminal, or dismiss this to try again.`
  },
  restacked: {
    title: 'The stack looks restacked',
    text: (b: string) =>
      `${b}: each sits on its parent now. Orca hasn't said Claude Code is done, so check its terminal before you Push.`
  },
  finished: {
    title: 'Claude Code finished',
    text: () => 'Check the stack below, then Push. Its session is still open: look over what it did, then close it.'
  },
  closed: {
    title: "Claude Code's terminal closed",
    text: (b: string) => `${b}: each sits on its parent now. Check the stack below, then Push.`
  }
} as const

const AGENT_TONE = {
  working: 'accent',
  waiting: 'warning',
  stopped: 'warning',
  restacked: 'success',
  finished: 'success',
  closed: 'success'
} as const

function AgentCallout({
  agent,
  onOpen,
  onClose,
  onDismiss,
  onCheck
}: {
  agent: AgentState | null | undefined
  onOpen?: (terminalId: string) => unknown
  onClose?: (terminalId: string) => unknown
  onDismiss?: () => unknown
  onCheck?: () => unknown
}) {
  if (!agent) return null
  const waiting = agent.state === 'waiting' || agent.state === 'stopped'
  const checkable = agent.state === 'working' || agent.state === 'stopped'
  const closable = agent.state === 'stopped' || agent.state === 'restacked' || agent.state === 'finished'
  const gone = agent.state === 'closed'
  const copy = AGENT_TEXT[agent.state]
  return (
    <Callout tone={AGENT_TONE[agent.state]} icon="bot" title={copy.title}>
      <Stack gap="xs">
        <Text size="sm">{copy.text(agent.branches.join(', '))}</Text>
        {agent.note && (
          <Text size="sm" muted>
            {agent.note}
          </Text>
        )}
        {/* A closed terminal leaves nothing to open, check on or close: only Dismiss. */}
        {!gone && (
          <Row gap="xs" wrap>
            <Button
              size="sm"
              icon="terminal"
              variant={waiting ? 'solid' : 'outline'}
              tone={waiting ? 'warning' : undefined}
              onPress={() => onOpen?.(agent.terminalId)}
            >
              {waiting ? 'Go to Claude Code' : 'Open terminal'}
            </Button>
            {checkable && (
              <Button size="sm" icon="refresh" variant="outline" onPress={onCheck}>
                Check stack
              </Button>
            )}
            {closable && (
              <Button size="sm" icon="close" variant="outline" onPress={() => onClose?.(agent.terminalId)}>
                Close Claude Code
              </Button>
            )}
          </Row>
        )}
        {/* Dismiss always gets its own row, last, as in every result callout. */}
        {(closable || gone) && (
          <Row>
            <Button size="sm" variant="outline" onPress={onDismiss}>
              Dismiss
            </Button>
          </Row>
        )}
      </Stack>
    </Callout>
  )
}

/** The title and Refresh always show; the body is the spinner, an empty state or the stack. */
export function PanelView({
  current,
  list = null,
  onOpenStack,
  onToggleOlder,
  onShowList,
  repoTabs = {},
  onChooseRepo,
  deciding = false,
  readError = null,
  fetchError = null,
  progress = {},
  prs,
  loading,
  onRefresh,
  closeOut = null,
  closeOutActions = {},
  ...actions
}: {
  current: StackView | null
  readError?: string | null
  fetchError?: string | null
  progress?: Record<string, ProgressEvent>
  prs: PrsView | null
  loading: boolean
  onRefresh: () => unknown
  closeOut?: CloseOutState | null
  closeOutActions?: CloseOutActions
} & {
  /** The list of every stack, in place of one stack; null shows the stack. */
  list?: {
    stacks: StackSummary[] | null
    statuses: Record<string, StackStatus>
    /** What the list is grouped by; without it, `statuses`. */
    placed?: Record<string, StackStatus>
    olderOpen?: boolean
    unmatched?: string[]
    noBase?: string[]
  } | null
  onOpenStack?: (key: string) => unknown
  onToggleOlder?: (open: boolean) => unknown
  onShowList?: () => unknown
  /** The shown stack's other repos' tabs, on a stack in several repos. */
  repoTabs?: Record<string, RepoTab>
  onChooseRepo?: (repo: string) => unknown
  /** Not yet known whether the focused workspace is on a stack: the title and a spinner, nothing of a stack's. */
  deciding?: boolean
} & Actions) {
  const stack = current?.kind === 'stack' ? current : null
  if (actions.atlassianPage) return <AtlassianPage page={actions.atlassianPage} actions={actions} />
  if (list && !closeOut) {
    // The stacks above the older fold: what the list shows without opening anything.
    const shownCount = list.stacks ? splitByAge(list.stacks, Date.now()).recent.length : 0
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>Stacked PRs</Heading>
          <Row gap="sm" align="center">
            {shownCount > 0 && <Text size="sm" muted>{`${shownCount} ${shownCount === 1 ? 'stack' : 'stacks'}`}</Text>}
            <IconButton icon="plug" label="Atlassian" tooltip="Atlassian: Bitbucket connection and Jira links" onPress={actions.onOpenAtlassian} />
            <IconButton icon="refresh" label="Refresh" disabled={loading} onPress={onRefresh} />
          </Row>
        </Row>
        <BitbucketListCallout statuses={list.statuses} onConnect={actions.onOpenAtlassian} />
        {readError && (
          <Callout tone="danger" title="Couldn't list the stacks">
            <Text size="sm">{readError}</Text>
          </Callout>
        )}
        {(list.stacks || !readError) && (
          <StackList
            stacks={list.stacks}
            statuses={list.statuses}
            placed={list.placed ?? list.statuses}
            olderOpen={!!list.olderOpen}
            unmatched={list.unmatched ?? []}
            noBase={list.noBase ?? []}
            claims={actions.claims ?? {}}
            onOpen={onOpenStack}
            onToggleOlder={onToggleOlder}
          />
        )}
      </Stack>
    )
  }
  if (closeOut) {
    return (
      <CloseOutView state={closeOut} stackKey={stack?.key ?? null} onRetry={actions.onCloseOut} {...closeOutActions} />
    )
  }
  if (deciding && !readError) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>Stacked PRs</Heading>
          <IconButton icon="refresh" label="Refresh" disabled={loading} onPress={onRefresh} />
        </Row>
        <Spinner label="Loading" />
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {onShowList && (
        <Row>
          <Button size="sm" variant="ghost" disabled={!isIdle(actions)} onPress={onShowList}>
            ← All stacks
          </Button>
        </Row>
      )}
      <Row justify="between" align="center">
        {/* The repo is its own line: inline, a long name wrapped the heading onto two lines. */}
        <Box grow shrink minWidth={0}>
          {/* The key is inline text inside the heading, so it sits on the title's baseline. */}
          <Heading>
            Stacked PRs
            {stack && (
              <Text muted weight="regular">
                {' · '}
              </Text>
            )}
            {stack && (
              <Text tone="accent" weight="regular">
                {stack.ticketUrl ? <Link href={stack.ticketUrl}>{stack.key}</Link> : stack.key}
              </Text>
            )}
          </Heading>
          {stack && (
            <Text size="sm" muted truncate>
              {stack.repo}
            </Text>
          )}
        </Box>
        <IconButton icon="refresh" label="Refresh" disabled={loading || actions.busy !== null} onPress={onRefresh} />
      </Row>
      {stack && stack.repos.length > 1 && <RepoTabs stack={stack} tabs={repoTabs} actions={actions} onChoose={onChooseRepo} />}
      {/* Tighter under the repo-switch line, which already spaces the actions from what follows. */}
      <Stack gap={stack && stack.repos.length > 1 ? 'xs' : 'md'}>
        {stack && (
          <Stack gap="xs">
            <StackToolbar stack={stack} prs={prs} actions={actions} />
            {stack.repos.length > 1 && <RepoSwitchWait actions={actions} />}
          </Stack>
        )}
        <Stack gap="md">
          {stack && <BitbucketStackCallout prs={prs} onConnect={actions.onOpenAtlassian} />}
          {stack && actions.pushAsked && <PushAsk stack={stack} claims={actions.claims ?? {}} actions={actions} />}
          {stack && ownership(stack, actions.claims) === 'not-mine' && (
            <Box columns={1}>
              <Button
                icon="delete"
                variant="outline"
                tone="danger"
                disabled={!isIdle(actions) || !actions.onForget}
                tooltip="Deletes its local branches and removes its workspaces here. Origin and its PRs aren't touched."
                onPress={actions.onForget}
              >
                Forget on this machine…
              </Button>
            </Box>
          )}
          {stack && stack.current === null && (
            <Text size="xs" muted>
              {`None of ${stack.key}'s branches is checked out, so Update and Restack wait. Check one out in a workspace.`}
            </Text>
          )}
          {fetchError && (
            <Callout tone="warning" title="Couldn't fetch from origin">
              <Text size="sm">{fetchError} Showing the branches as of the last fetch.</Text>
            </Callout>
          )}
          {readError && (
            <Callout tone="danger" title="Couldn't read the stack">
              <Text size="sm">{readError}</Text>
            </Callout>
          )}
          <AgentCallout
            agent={actions.agent}
            onOpen={actions.onOpenAgent}
            onClose={actions.onCloseAgent}
            onDismiss={actions.onDismissAgent}
            onCheck={actions.onCheckAgent}
          />
          <OutcomeCallout
            outcome={actions.outcome}
            defaultBranch={stack?.defaultBranch ?? null}
            onDismiss={actions.onDismissOutcome}
            onUpdate={actions.onUpdate}
            fetching={!!actions.fetching}
            onPushAnyway={actions.onPushAnyway}
            onPushOverwrite={actions.onPushOverwrite}
            onFix={actions.onFix}
            onRestack={actions.onRestack}
            onResolveConflict={actions.onResolveConflict}
            idle={isIdle(actions)}
          />
          {/* After a failed read there's nothing on its way: the error says so, no spinner. */}
          {(current || !readError) && <Body current={current} prs={prs} progress={progress} actions={actions} />}
        </Stack>
      </Stack>
    </Stack>
  )
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 'es'}`

/** Nothing else runs while an action or Claude Code is mid-rebase; a landed rebase frees them. */
const isIdle = (actions: Actions) =>
  actions.busy === null &&
  (!actions.agent || actions.agent.state === 'restacked' || actions.agent.state === 'finished' || actions.agent.state === 'closed')

const ACTION_WORDS: Record<ActionName, string> = { restack: 'Restack', push: 'Push', update: 'Update', retarget: 'Retarget', fix: 'the fix' }

/**
 * A tab per repo with the stack's key: its name, the branch numbers it holds, and an amber dot when one
 * of them is behind or waits to be pushed. Not Orca's Tabs: their labels are plain strings, so the dot
 * can't take a tone, and two long repo names scrolled sideways. Switching waits while an action runs or
 * Claude Code resolves, since both act in the repo they started in.
 */
function RepoTabs({
  stack,
  tabs,
  actions,
  onChoose
}: {
  stack: Extract<StackView, { kind: 'stack' }>
  tabs: Record<string, RepoTab>
  actions: Actions
  onChoose?: (repo: string) => unknown
}) {
  const locked = !isIdle(actions)
  const columns = Math.min(stack.repos.length, 4) as 2 | 3 | 4
  return (
    <Box columns={columns} gap="xs">
      {stack.repos.map((repo) => {
        const chosen = repo === stack.repo
        const tab = chosen ? repoTab(stack.entries) : tabs[repo]
        return (
          <Box key={`repotab:${repo}`} border={chosen ? 'accent' : true} radius="md">
            <List>
              <ListItem current={chosen} disabled={locked} onPress={() => onChoose?.(repo)}>
                <Stack gap="none">
                  <Text size="sm" weight="medium" truncate>
                    {repo}
                  </Text>
                  {tab && (
                    <Text size="xs" muted>
                      {tab.range}
                      {tab.attention && (
                        <Text size="xs" tone="warning">
                          {' ●'}
                        </Text>
                      )}
                    </Text>
                  )}
                </Stack>
              </ListItem>
            </List>
          </Box>
        )
      })}
    </Box>
  )
}

/** Under the stack actions, why the repo tabs are disabled. Above any callout, so it stays by the buttons. */
function RepoSwitchWait({ actions }: { actions: Actions }) {
  const locked = !isIdle(actions)
  const waitingFor = actions.busy ? ACTION_WORDS[actions.busy] : 'Claude Code'
  // The line keeps its height when empty, so the list below doesn't jump as it comes and goes.
  return (
    <Text size="xs" muted>
      {locked ? `Switching repos waits for ${waitingFor} to finish.` : ' '}
    </Text>
  )
}

/**
 * A line per repo on the card of a stack in several repos: the name over its branches and how many
 * aren't pushed, with its own PR pills on the right. Two lines per repo: on one, a long name ran under
 * its pills.
 */
function RepoLines({ stack, status }: { stack: StackSummary; status: StackStatus | undefined }) {
  return (
    <Stack gap="xs">
      {stack.perRepo.map((repo) => {
        const line = repoLine(repo, status)
        return (
          <Box key={`repoline:${repo.repo}`} direction="row" justify="between" align="center" gap="sm">
            <Box grow shrink minWidth={0}>
              <Text size="sm" truncate>
                {repo.repo}
              </Text>
              <Text size="xs" muted>
                {line.branches}
                {line.unpushed && (
                  <Text size="xs" tone="warning">
                    {` · ${line.unpushed}`}
                  </Text>
                )}
              </Text>
            </Box>
            {line.pills && (
              <Box shrink={false} direction="row" gap="xs">
                {line.pills.map((pill) => (
                  <Badge key={pill.text} tone={pill.tone}>
                    {pill.text}
                  </Badge>
                ))}
              </Box>
            )}
          </Box>
        )
      })}
    </Stack>
  )
}

/** Every stack action in one place, under the header: Update, then Restack and Push. */
function StackToolbar({
  stack,
  prs,
  actions
}: {
  stack: Extract<StackView, { kind: 'stack' }>
  prs: PrsView | null
  actions: Actions
}) {
  const { entries, defaultBranch } = stack
  const byBranch = prs?.kind === 'ok' ? prs.byBranch : {}
  // The first branch being behind develop is Update from develop's job, not Restack's.
  const canRestack = entries
    .filter((e) => !e.inDefault)
    .slice(1)
    .some((e) => (e.behind ?? 0) > 0)
  // Push waits while a branch is merged into its parent (its callout asks what to do first), or
  // while a branch is off its parent: pushed, its PR would miss what's below it.
  const toPush = entries.filter((e) => e.needsPush && !e.inDefault && !e.mergedInto).length
  const merging = entries.some((e) => e.mergedInto)
  const offParent = entries
    .filter((e) => !e.inDefault && !e.mergedInto)
    .flatMap((e) => {
      if (parentLost(e, byBranch[e.branch])) return [`${e.branch} has no known parent.`]
      if (e.parent !== defaultBranch && (e.behind ?? 0) > 0) return [`${e.branch} isn't on ${e.parent}. Restack first.`]
      return []
    })
  const idle = isIdle(actions)
  // Read by key with none of its branches checked out anywhere: nowhere to rebase.
  const rebasable = stack.current !== null
  const noCheckout = `Check out one of ${stack.key}'s branches in a workspace to Update or Restack.`
  // Every branch merged: Update would only fetch and move nothing, so Close out is what's left.
  const allMerged = entries.every((e) => e.inDefault || byBranch[e.branch]?.state === 'MERGED')
  let updateTip: string | undefined
  if (allMerged) updateTip = 'Every branch is merged; nothing left to update.'
  else if (!rebasable) updateTip = noCheckout
  else if (actions.fetching) updateTip = 'Fetching from origin…'
  return (
    <Toolbar label="Stack actions">
      {/* Update has the top row to itself, full width; Restack and Push, or Close out, the row below. */}
      <Box grow gap="xs" align="stretch">
        {defaultBranch && (
          <Box columns={1}>
            <Button
              icon="download"
              variant="outline"
              disabled={!idle || !rebasable || !!actions.fetching || allMerged}
              tooltip={updateTip}
              onPress={actions.onUpdate}
            >
              {actions.busy === 'update' ? 'Updating…' : `Update from ${defaultBranch}`}
            </Button>
          </Box>
        )}
        <StackActions
          prs={prs}
          closable={closable(entries, prs)}
          closeOutWait={closeOutWait(stack.repo, stack.repos, actions.stackStatus ?? undefined)}
          owner={ownership(stack, actions.claims)}
          idle={idle}
          canRestack={canRestack}
          rebasable={rebasable ? null : noCheckout}
          toPush={toPush}
          merging={merging}
          offParent={offParent}
          actions={actions}
        />
      </Box>
    </Toolbar>
  )
}

const FAILED_TITLE: Record<ActionName, string> = {
  restack: 'Restack failed',
  push: 'Push failed',
  update: 'Update failed',
  retarget: 'Retarget failed',
  fix: 'Fix failed'
}

const FIX_TITLE: Record<Fix, { done: string; failed: string }> = {
  'keep-merge': { done: 'Kept the merge', failed: "Couldn't keep the merge" },
  'undo-merge': { done: 'Undid the merge', failed: "Couldn't undo the merge" },
  'take-origin': { done: "Took origin's", failed: "Couldn't take origin's" },
  'fold-merge': { done: 'Folded back in', failed: "Couldn't fold it back in" }
}

function OutcomeCallout({
  outcome,
  defaultBranch,
  onDismiss,
  onUpdate,
  fetching = false,
  onPushAnyway,
  onPushOverwrite,
  onFix,
  onRestack,
  onResolveConflict,
  idle = true
}: {
  outcome: Outcome | null
  defaultBranch: string | null
  onDismiss?: () => unknown
  onUpdate?: () => unknown
  /** A check pass is fetching from origin: Update waits for it. */
  fetching?: boolean
  onPushAnyway?: () => unknown
  onPushOverwrite?: () => unknown
  onFix?: (branch: string, fix: Fix) => unknown
  onRestack?: () => unknown
  onResolveConflict?: (action: 'restack' | 'update') => unknown
  /** Nothing else is running, so a button here can start something. */
  idle?: boolean
}) {
  if (!outcome) return null
  if (outcome.action === 'fix') {
    const { result } = outcome
    const title = FIX_TITLE[outcome.fix]
    return result.ok ? (
      <ResultCallout onDismiss={onDismiss} tone="success" title={title.done}>
        <Text size="sm">{result.detail}</Text>
      </ResultCallout>
    ) : (
      <ResultCallout onDismiss={onDismiss} tone="danger" title={title.failed}>
        <Text size="sm">{result.message}</Text>
      </ResultCallout>
    )
  }
  if (outcome.action === 'retarget') {
    const result = outcome.result
    return result.ok ? (
      <ResultCallout onDismiss={onDismiss} tone="success" title="Retargeted">
        <Text size="sm">{`PR #${result.id} now targets ${result.destination}.`}</Text>
      </ResultCallout>
    ) : (
      <ResultCallout onDismiss={onDismiss} tone="danger" title="Retarget failed">
        <Text size="sm">{result.message}</Text>
      </ResultCallout>
    )
  }
  if (outcome.action === 'failed') {
    return (
      <ResultCallout onDismiss={onDismiss} tone="danger" title={FAILED_TITLE[outcome.during]}>
        <Text size="sm">{outcome.message}</Text>
      </ResultCallout>
    )
  }
  if (outcome.action === 'push') {
    const { pushed, failed, staleBase, held, mergedInto, notOnParent } = outcome.result
    if (notOnParent) {
      return (
        <ResultCallout onDismiss={onDismiss} tone="warning" title="Not restacked: nothing pushed">
          <Text size="sm">{`${notOnParent.join(', ')} isn't on its parent yet. Restack, then Push.`}</Text>
          <Row>
            <Button size="sm" icon="layers" variant="solid" tone="warning" onPress={onRestack}>
              Restack
            </Button>
          </Row>
        </ResultCallout>
      )
    }
    if (mergedInto) {
      return (
        <ResultCallout onDismiss={onDismiss} tone="warning" title="Merged into a parent: nothing pushed">
          <Text size="sm">
            {`${mergedInto.map((m) => `${m.branch} was merged into ${m.into}`).join('; ')}. Keep the merge or undo it first.`}
          </Text>
        </ResultCallout>
      )
    }
    if (held) {
      return (
        <ResultCallout onDismiss={onDismiss} tone="warning" title="Origin has commits you don't: nothing pushed">
          {held.map((h) => (
            <Text key={h.branch} size="sm">{`${h.branch}: ${h.commits.join(', ')}`}</Text>
          ))}
          <Text size="sm">
            Take origin's copy where it's only ahead, then Restack. Or overwrite origin to drop these commits there.
          </Text>
          <Row gap="xs" wrap>
            {held
              .filter((h) => h.canTake)
              .map((h) => (
                <Button
                  key={h.branch}
                  size="sm"
                  icon="download"
                  variant="solid"
                  tone="warning"
                  onPress={() => onFix?.(h.branch, 'take-origin')}
                >
                  {`Take origin's ${h.branch}`}
                </Button>
              ))}
            <Button size="sm" icon="upload" variant="outline" tone="danger" onPress={onPushOverwrite}>
              Overwrite origin
            </Button>
          </Row>
        </ResultCallout>
      )
    }
    if (staleBase) {
      const commits = `${staleBase.behind} commit${staleBase.behind === 1 ? '' : 's'}`
      return (
        <ResultCallout onDismiss={onDismiss} tone="warning" title={`${staleBase.defaultBranch} moved: nothing pushed`}>
          <Text size="sm">
            {`${staleBase.branch} is ${commits} behind origin/${staleBase.defaultBranch}. Update first, or every branch gets pushed again after it.`}
          </Text>
          <Row gap="xs" wrap>
            <Button size="sm" icon="download" variant="solid" tone="warning" disabled={fetching} onPress={onUpdate}>
              {`Update from ${staleBase.defaultBranch}`}
            </Button>
            <Button size="sm" icon="upload" variant="outline" onPress={onPushAnyway}>
              Push anyway
            </Button>
          </Row>
        </ResultCallout>
      )
    }
    if (failed.length) {
      return (
        <ResultCallout onDismiss={onDismiss} tone="danger" title="Push failed">
          <Text size="sm">
            {failed.map((f) => `${f.branch}: ${f.message}`).join('. ')}
            {pushed.length ? ` Pushed: ${pushed.join(', ')}.` : ''}
          </Text>
        </ResultCallout>
      )
    }
    return null
  }
  const result = outcome.result
  const updating = outcome.action === 'update'
  const base = defaultBranch ?? 'the default branch'
  if (result.kind === 'refused') {
    return (
      <ResultCallout onDismiss={onDismiss} tone="warning" title={updating ? "Can't update" : "Can't restack"}>
        <Text size="sm">{result.detail}</Text>
      </ResultCallout>
    )
  }
  if (result.kind === 'conflict') {
    // Handed to Claude Code: its own callout says what's happening.
    if (result.agent) return null
    const missing = result.claude === 'missing' ? ' Install Claude Code and it can resolve conflicts like this one.' : ''
    const failed = result.agentError ? ` Couldn't start Claude Code: ${result.agentError}` : ''
    return (
      <ResultCallout onDismiss={onDismiss} tone="danger" title="Conflict">
        <Stack gap="sm">
          <Text size="sm">{`The rebase hit a conflict and was aborted; nothing changed.${failed}${missing}`}</Text>
          {result.claude === 'available' && (
            <Row>
              <Button size="sm" icon="bot" disabled={!idle} onPress={() => onResolveConflict?.(updating ? 'update' : 'restack')}>
                Resolve with Claude Code
              </Button>
            </Row>
          )}
        </Stack>
      </ResultCallout>
    )
  }
  const dropped = result.dropped?.length ? ` Dropped (already in ${base}): ${result.dropped.join(', ')}.` : ''
  if (updating && !result.moved.length) {
    return (
      <ResultCallout onDismiss={onDismiss} tone="neutral" title={`Already on the latest ${base}`}>
        <Text size="sm">Nothing to move.{dropped}</Text>
      </ResultCallout>
    )
  }
  if (updating) {
    return (
      <ResultCallout onDismiss={onDismiss} tone="success" title={`Updated from ${base}`}>
        <Text size="sm">
          Moved {result.moved.join(', ')}.{dropped} Push to update the PRs.
        </Text>
      </ResultCallout>
    )
  }
  if (!result.moved.length) {
    return (
      <ResultCallout onDismiss={onDismiss} tone="neutral" title="Already stacked">
        <Text size="sm">Nothing to restack: every branch sits on the one below.</Text>
      </ResultCallout>
    )
  }
  return (
    <ResultCallout onDismiss={onDismiss} tone="success" title="Restacked">
      <Text size="sm">Moved {result.moved.join(', ')}. Push to update the PRs.</Text>
    </ResultCallout>
  )
}

/** An action's result, with a way to put it away. */
/**
 * Toolbar's second row. Everything merged or declined: Restack and Push have nothing left to do, so
 * Close out takes their place. Until the PRs say which, a disabled button holds the slot instead of
 * flashing the wrong buttons; being a button, it's their height, so nothing shifts when they land.
 */
function StackActions({
  prs,
  closable,
  closeOutWait,
  owner,
  idle,
  canRestack,
  rebasable,
  toPush,
  merging,
  offParent,
  actions
}: {
  prs: PrsView | null
  closable: boolean
  /** On a stack in several repos, what Close out waits for in the others; null when nothing. */
  closeOutWait: string | null
  /** Close out is the stack's owner's to run: absent on one that isn't yours, waiting on a shared one's claim. */
  owner: Ownership
  idle: boolean
  canRestack: boolean
  /** Why nothing can be rebased, or null when it can. */
  rebasable: string | null
  toPush: number
  merging: boolean
  offParent: string[]
  actions: Actions
}) {
  if (prs === null) {
    return (
      <Box columns={1}>
        <Button variant="outline" disabled>
          Loading PRs…
        </Button>
      </Box>
    )
  }
  if (closable && owner === 'not-mine') return null
  if (closable) {
    const unclaimed = owner === 'shared'
    // Tooltips only show on hover, so what it waits for in the other repos is a line under it too.
    return (
      <Stack gap="xs">
        <Box columns={1}>
          <Button
            icon="check"
            variant="outline"
            disabled={!idle || !actions.onCloseOut || unclaimed || closeOutWait !== null}
            tooltip={unclaimed ? 'Claim it as yours to close it out.' : (closeOutWait ?? undefined)}
            onPress={actions.onCloseOut}
          >
            Close out stack…
          </Button>
        </Box>
        {closeOutWait && (
          <Text size="xs" muted>
            {closeOutWait}
          </Text>
        )}
      </Stack>
    )
  }
  return (
    <Box columns={2} gap="xs">
      <Button
        icon="layers"
        variant="outline"
        disabled={!idle || !canRestack || rebasable !== null}
        tooltip={rebasable ?? undefined}
        onPress={actions.onRestack}
      >
        {actions.busy === 'restack' ? 'Restacking…' : 'Restack'}
      </Button>
      <Button
        icon="upload"
        variant="outline"
        disabled={!idle || toPush === 0 || merging || offParent.length > 0}
        tooltip={offParent.length ? offParent.join(' ') : undefined}
        onPress={actions.onPush}
      >
        {actions.busy === 'push' ? 'Pushing…' : toPush ? `Push ${plural(toPush, 'branch')}` : 'Push'}
      </Button>
    </Box>
  )
}

/** Push on a stack that isn't yours waits here: whose branches it rewrites, then Push anyway or Cancel. */
function PushAsk({ stack, claims, actions }: { stack: Extract<StackView, { kind: 'stack' }>; claims: Claims; actions: Actions }) {
  const names = (stack.authors?.others ?? []).map((o) => o.name).join(', ')
  const says =
    ownership(stack, claims) === 'not-mine'
      ? `${stack.key} is ${names}'s. Push rewrites their branches on origin, and the open PRs pick that up.`
      : `${stack.key} isn't only yours: ${names} wrote commits on it. Push rewrites its branches on origin, and the open PRs pick that up.`
  return (
    <Callout tone="warning" title="Push to someone else's branches?">
      <Stack gap="sm">
        <Text size="sm">{says}</Text>
        <Row gap="sm">
          <Button size="sm" icon="upload" variant="outline" tone="warning" onPress={actions.onConfirmPush}>
            Push anyway
          </Button>
          <Button size="sm" variant="ghost" onPress={actions.onCancelPush}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function ResultCallout({ onDismiss, children, ...callout }: CalloutProps & { onDismiss?: () => unknown }) {
  return (
    <Callout {...callout}>
      <Stack gap="xs">
        {children}
        {onDismiss && (
          <Row>
            <Button size="sm" variant="outline" onPress={onDismiss}>
              Dismiss
            </Button>
          </Row>
        )}
      </Stack>
    </Callout>
  )
}

function StackRows({
  stack,
  prs,
  progress,
  agent,
  onOpenAgent,
  actions
}: {
  stack: Extract<StackView, { kind: 'stack' }>
  prs: PrsView | null
  progress: Record<string, ProgressEvent>
  agent?: AgentState | null
  onOpenAgent?: (terminalId: string) => unknown
  actions: Actions
}) {
  const rows = buildRows(stack, prs, progress)
  return (
    <Stack gap="none">
      {rows.flatMap((row, i) => [
        // An arrow from the card above down to this one, the branch it sits on.
        i > 0 && (
          <Box key={`link:${row.key}`} direction="row" justify="center">
            <Text size="xs" muted>
              ↓
            </Text>
          </Box>
        ),
          <Box
            key={`card:${row.key}`}
            direction="row"
            align="start"
            gap="xs"
            padding="sm"
            radius="md"
            border={row.tone ?? true}
            background={row.current ? 'muted' : 'none'}
          >
            <Box grow gap="xs">
              <Row gap="xs" wrap align="center">
                <Text weight={row.current ? 'semibold' : 'medium'} muted={row.faded}>
                  {row.label}
                </Text>
                {row.badges.map((badge) => (
                  <Pill key={badge.text} badge={badge} />
                ))}
                {row.resolving && agent && (
                  <IconButton
                    icon="bot"
                    tone="accent"
                    size="xs"
                    variant="ghost"
                    label={`Open Claude Code for ${row.label}`}
                    onPress={() => onOpenAgent?.(agent.terminalId)}
                  />
                )}
              </Row>
              {row.detail && (
                <Text size="xs" muted>
                  {row.detail}
                  {row.isDefault && actions.fetching && ' · checking origin…'}
                  {row.isDefault && !actions.fetching && stack.fetchedAt === null && ' · not checked yet'}
                  {row.isDefault && !actions.fetching && stack.fetchedAt !== null && (
                    <>
                      {' · checked '}
                      <RelativeTime at={stack.fetchedAt} muted />
                    </>
                  )}
                </Text>
              )}
              {row.retargetTo && (
                <Row>
                  <Button
                    size="sm"
                    variant="outline"
                    tone="warning"
                    icon="branch"
                    disabled={!isIdle(actions)}
                    onPress={() => actions.onRetarget?.(row.key)}
                  >
                    {`Retarget → ${row.retargetTo}`}
                  </Button>
                </Row>
              )}
            </Box>
            {/* The card's right column, the same spot on each: a spinner until the PRs land, then the PR's pill, CI's under it. */}
            <Box align="end" gap="xs" shrink={false}>
              {prs === null && (
                <Box key={`spinner:${row.key}`} width={18} height={18} align="center" justify="center">
                  <Spinner label={`Checking ${row.label}`} labelHidden />
                </Box>
              )}
              {row.pr && (
                <Box key={`pr:${row.key}`}>
                  <Pill badge={row.pr} />
                </Box>
              )}
              {row.ci && (
                <Box key={`ci:${row.key}`}>
                  <Pill badge={row.ci} />
                </Box>
              )}
            </Box>
          </Box>
      ])}
    </Stack>
  )
}

/** A badge; one with a link is a pill-sized button that opens it (a Link holds only text). */
function Pill({ badge }: { badge: TreeBadge }) {
  if (!badge.href) return <Badge tone={badge.tone}>{badge.text}</Badge>
  return (
    <Button
      size="xs"
      variant="outline"
      tone={badge.tone === 'neutral' ? undefined : badge.tone}
      icon={badge.icon ?? 'open-external'}
      tooltip={badge.tooltip}
      onPress={() => openExternal(badge.href!)}
    >
      {badge.text}
    </Button>
  )
}

/** Why the PRs aren't shown, as a line under the cards; Bitbucket's own reasons get the callout at the top instead. */
function PrsStatus({ prs }: { prs: PrsView | null }) {
  // While they load, each card shows a spinner.
  if (!prs || prs.kind !== 'unavailable' || connectable(prs)) return null
  return (
    <Text size="xs" tone={prs.reason === 'failed' ? 'danger' : undefined} muted={prs.reason !== 'failed'}>
      {prUnavailableText(prs)}
      {prs.message ? ` ${prs.message}` : ''}
    </Text>
  )
}

/** PRs Bitbucket can't read until it's connected, or connected again. */
const connectable = (prs: Extract<PrsView, { kind: 'unavailable' }>) =>
  prs.host === 'Bitbucket' && (prs.reason === 'signed-out' || prs.reason === 'rejected')

/** One line near the top of a Bitbucket stack whose PRs need a connection, so a tall stack doesn't hide it. */
function BitbucketStackCallout({ prs, onConnect }: { prs: PrsView | null; onConnect?: () => unknown }) {
  if (!prs || prs.kind !== 'unavailable' || !connectable(prs)) return null
  if (prs.noKeyStore) {
    return (
      <Callout tone="warning" title="Bitbucket can't be connected here">
        <Text size="sm">Orca has no key store on this system to keep a token in, so PRs and CI can't be read. Everything git does still works.</Text>
      </Callout>
    )
  }
  const rejected = prs.reason === 'rejected'
  return (
    <Callout tone={rejected ? 'danger' : 'warning'} title={rejected ? 'Bitbucket rejected the saved token' : "Bitbucket isn't connected"}>
      <Row justify="between" align="center" gap="sm">
        <Text size="sm">{rejected ? 'PRs and CI need a new token.' : 'PRs and CI need it. Restack, Update and Push work without it.'}</Text>
        <Button size="sm" onPress={onConnect}>
          {rejected ? 'Connect again' : 'Connect'}
        </Button>
      </Row>
    </Callout>
  )
}

/** Above the list: the stacks whose PRs Bitbucket won't read until it's connected, with the way to connect. */
function BitbucketListCallout({ statuses, onConnect }: { statuses: Record<string, StackStatus>; onConnect?: () => unknown }) {
  const needs = (reason: 'signed-out' | 'rejected') =>
    Object.entries(statuses)
      .filter(([, status]) => status.repos.some((r) => r.kind === 'unavailable' && r.host === 'Bitbucket' && r.reason === reason))
      .map(([key]) => key)
  const rejected = needs('rejected')
  const keys = rejected.length ? rejected : needs('signed-out')
  if (!keys.length) return null
  return (
    <Callout tone={rejected.length ? 'danger' : 'warning'} title={rejected.length ? 'Bitbucket rejected the saved token' : "Bitbucket isn't connected"}>
      <Row justify="between" align="center" gap="sm">
        <Text size="sm">{`PRs and CI can't be read for ${keys.join(', ')}.`}</Text>
        <Button size="sm" onPress={onConnect}>
          {rejected.length ? 'Connect again' : 'Connect'}
        </Button>
      </Row>
    </Callout>
  )
}

const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens'
const TOKEN_SCOPES = 'read:account, read:user:bitbucket, read:repository:bitbucket, read:pullrequest:bitbucket, write:pullrequest:bitbucket'

/** The Atlassian page: the Bitbucket connection, checked with Bitbucket, and the Jira Cloud team ticket links go to. */
function AtlassianPage({ page, actions }: { page: AtlassianPageState; actions: Actions }) {
  const { status } = page
  const jira = actions.jira ?? { team: '', draft: null, error: null }
  const form = actions.bitbucket ?? NO_FORM
  // Save waits for something to save: a Jira edit, or anything typed into Bitbucket's open form.
  const changed = jira.draft !== null || (bitbucketFormOpen(page) && (form.email.trim() !== '' || form.token.trim() !== ''))
  return (
    <Stack gap="md">
      <Row>
        <Button size="sm" variant="ghost" disabled={actions.bitbucket?.connecting} onPress={actions.onCloseAtlassian}>
          ← Back
        </Button>
      </Row>
      <Heading>Atlassian</Heading>
      <Stack gap="sm">
        <Heading level={3}>Bitbucket</Heading>
        <Text size="sm" muted>
          PRs and CI for repos on bitbucket.org come from Bitbucket's API, with your Atlassian email and an API token. The token is kept in Orca's encrypted secrets and never shown again.
        </Text>
        {page.error && (
          <Text size="sm" tone="danger">
            {page.error}
          </Text>
        )}
        {page.notice && (
          <Callout tone="neutral" title="Disconnected">
            <Text size="sm">{page.notice}</Text>
          </Callout>
        )}
        {page.steps && <CheckList steps={page.steps} />}
        {!page.steps && !status && !page.error && <Spinner label="Checking Bitbucket" />}
        {!page.steps && status && <BitbucketAccount status={status} replacing={page.replacing} actions={actions} />}
      </Stack>
      <JiraSection jira={jira} actions={actions} />
      <Row justify="end">
        <Button size="sm" disabled={!changed || !!page.steps} onPress={actions.onSaveAtlassian}>
          {page.steps?.[0]?.id === 'check' ? 'Saving…' : 'Save'}
        </Button>
      </Row>
    </Stack>
  )
}

/** The Jira Cloud team: only the part before `.atlassian.net` is typed. */
function JiraSection({ jira, actions }: { jira: JiraField; actions: Actions }) {
  return (
    <Stack gap="sm">
      <Heading level={3}>Jira</Heading>
      {/* A team name is short: the field stays narrow, with its fixed suffix beside it. */}
      <Box direction="row" align="center" gap="sm">
        <Box grow shrink minWidth={0} maxWidth={180}>
          <Input
            label="Jira team"
            labelHidden
            value={jira.draft ?? jira.team}
            placeholder="your-team"
            onChange={(value) => actions.onJiraField?.(value)}
            onSubmit={() => actions.onSaveAtlassian?.()}
          />
        </Box>
        <Text size="sm" muted>
          .atlassian.net
        </Text>
      </Box>
      {jira.error ? (
        <Text size="sm" tone="danger">
          {jira.error}
        </Text>
      ) : (
        <Text size="xs" muted>
          {jira.team
            ? `A stack whose key is an issue key links to its ticket: PROJ-123 links to ${jira.team}.atlassian.net/browse/PROJ-123.`
            : 'No ticket links. Set your Jira Cloud team and a stack whose key is an issue key links to its ticket.'}
        </Text>
      )}
    </Stack>
  )
}

function BitbucketAccount({ status, replacing, actions }: { status: BitbucketStatus; replacing: boolean; actions: Actions }) {
  if (status.state === 'no-key-store') {
    return (
      <Callout tone="warning" title="Bitbucket can't be connected here">
        <Text size="sm">Orca has no key store on this system to keep a token in, so PRs and CI can't be read. Everything git does still works.</Text>
      </Callout>
    )
  }
  if (status.state === 'signed-out') return <ConnectForm actions={actions} />
  const saved = (
    <Row gap="sm">
      {status.state !== 'rejected' && !replacing && (
        <Button size="sm" variant="outline" onPress={actions.onReplaceToken}>
          Replace token
        </Button>
      )}
      <Button size="sm" variant="ghost" tone="danger" disabled={actions.bitbucket?.connecting} onPress={actions.onDisconnectBitbucket}>
        Disconnect
      </Button>
    </Row>
  )
  if (status.state === 'connected') {
    return (
      <Stack gap="md">
        <Callout tone="success" title="Connected">
          <Text size="sm">{`Connected as ${status.email}. A token is saved.`}</Text>
        </Callout>
        {saved}
        {replacing && <ConnectForm actions={actions} />}
      </Stack>
    )
  }
  const rejected = status.state === 'rejected'
  return (
    <Stack gap="md">
      <Callout tone={rejected ? 'danger' : 'warning'} title={rejected ? 'Bitbucket rejected the saved token' : "Couldn't check the saved token"}>
        <Text size="sm">{rejected ? `The token saved for ${status.email} no longer works. Connect again with a new one.` : `A token is saved for ${status.email}. ${status.message}`}</Text>
      </Callout>
      {saved}
      {(rejected || replacing) && <ConnectForm actions={actions} />}
    </Stack>
  )
}

/** The email and token fields: the token clears as Save sends it, and the worker saves both only once Bitbucket takes them. */
function ConnectForm({ actions }: { actions: Actions }) {
  const form = actions.bitbucket ?? NO_FORM
  return (
    <Stack gap="sm">
      <Input
        label="Atlassian email"
        value={form.email}
        placeholder="you@example.com"
        disabled={form.connecting}
        onChange={(value) => actions.onBitbucketField?.('email', value)}
        onSubmit={() => actions.onSaveAtlassian?.()}
      />
      <Input
        label="Bitbucket API token"
        type="password"
        value={form.token}
        disabled={form.connecting}
        onChange={(value) => actions.onBitbucketField?.('token', value)}
        onSubmit={() => actions.onSaveAtlassian?.()}
      />
      <Text size="xs" muted>{`Scopes: ${TOKEN_SCOPES}.`}</Text>
      {form.error && (
        <Text size="sm" tone="danger">
          {form.error}
        </Text>
      )}
      <Row>
        <Button size="sm" variant="ghost" icon="open-external" tooltip="Atlassian's API token page" onPress={() => openExternal(TOKEN_PAGE)}>
          Create a token
        </Button>
      </Row>
    </Stack>
  )
}

/**
 * The panel's home: every stack, yours first (ready to close out ahead), then shared ones, then ones
 * that aren't yours. A row opens its stack. Stacks with no workspace and no recent commit fold away,
 * their PRs unread until the fold opens.
 */
function StackList({
  stacks,
  statuses,
  placed,
  olderOpen,
  unmatched,
  noBase,
  claims,
  onOpen,
  onToggleOlder
}: {
  stacks: StackSummary[] | null
  statuses: Record<string, StackStatus>
  placed: Record<string, StackStatus>
  olderOpen: boolean
  unmatched: string[]
  noBase: string[]
  claims: Claims
  onOpen?: (key: string) => unknown
  onToggleOlder?: (open: boolean) => unknown
}) {
  if (!stacks) return <Spinner label="Finding stacks" />
  if (!stacks.length) {
    return (
      <EmptyState
        icon="layers"
        title="No stacks"
        description="Stacks are found by name, like PROJ-1_1, PROJ-1_2, in Orca's repos on this machine."
      />
    )
  }
  const { recent, older } = splitByAge(stacks, Date.now())
  const { ready, inProgress, shared, notMine } = groupStacks(recent, placed, claims)
  // Each stack is its own bordered card, pressed anywhere to open it: the key with its PRs on the right,
  // the line under it, then a shared stack's split. The focused one's border is the accent. A stack in
  // several repos has a line per repo with that repo's pills instead, and its key row says only whether
  // it's ready to close out, which is the whole stack's.
  const rows = (items: StackSummary[], showLoading: boolean) =>
    items.map((s) => {
      const owner = ownership(s, claims)
      // Until this load reads its PRs, a card shows the ones it was placed by, with a spinner.
      const checking = !statuses[s.key] && showLoading
      const status = statuses[s.key] ?? placed[s.key]
      const multiRepo = s.perRepo.length > 1
      const readyPill = status && owner === 'mine' && readyToCloseOut(status) ? [{ text: 'ready to close out', tone: 'success' as const }] : []
      const pills = multiRepo ? (status ? readyPill : null) : statusBadges(status, owner === 'mine')
      return (
        <Box key={`stackcard:${s.key}`} border={s.focused ? 'accent' : true} radius="md">
          <List>
            <ListItem key={`stack:${s.key}`} onPress={() => onOpen?.(s.key)}>
              <Stack gap="xs">
                <Row justify="between" align="center" gap="sm">
                  <Text weight="semibold">{s.key}</Text>
                  <Row gap="xs" wrap justify="end" align="center">
                    {checking && (
                      <Box key={`spinner:${s.key}`} width={18} height={18} align="center" justify="center">
                        <Spinner label={`Checking ${s.key}'s PRs`} labelHidden />
                      </Box>
                    )}
                    {pills?.map((pill) => (
                      <Badge key={pill.text} tone={pill.tone}>
                        {pill.text}
                      </Badge>
                    ))}
                  </Row>
                </Row>
                {multiRepo ? (
                  <RepoLines stack={s} status={status} />
                ) : (
                  <Text size="sm" muted>
                    {stackMeta(s)}
                    {s.focused && (
                      <Text size="sm" tone="accent">
                        {' · this workspace'}
                      </Text>
                    )}
                  </Text>
                )}
                {owner === 'shared' && s.authors && (
                  <Row>
                    <Badge tone="warning">{splitLabel(s.authors)}</Badge>
                  </Row>
                )}
              </Stack>
            </ListItem>
          </List>
        </Box>
      )
    })
  const heading = (label: string, hint?: string) => (
    <Row key={`headrow:${label}`} justify="between" align="center">
      <Text key={`heading:${label}`} size="sm" muted>
        {label}
      </Text>
      {hint && (
        <Text size="sm" muted>
          {hint}
        </Text>
      )}
    </Row>
  )
  const group = (label: string, items: StackSummary[], hint?: string) =>
    items.length > 0 && (
      <Stack key={`group:${label}`} gap="sm">
        {heading(label, hint)}
        {rows(items, true)}
      </Stack>
    )
  const olderGrouped = groupStacks(older, placed, claims)
  return (
    <Stack gap="md">
      {group('Ready to close out', ready)}
      {group('In progress', inProgress)}
      {group('Shared', shared, 'open one to claim it')}
      {group('Not mine', notMine)}
      {recent.length === 0 && (
        <Text size="sm" muted>
          {`No stack has a workspace or a commit in the last ${RECENT_DAYS} days.`}
        </Text>
      )}
      {older.length > 0 && (
        <Collapsible
          title={`${older.length} older ${older.length === 1 ? 'stack' : 'stacks'}`}
          description={`No workspace and no commit in ${RECENT_DAYS} days. Opening this reads their PRs.`}
          open={olderOpen}
          onChange={onToggleOlder}
        >
          <Stack key="group:Older" gap="sm">
            {heading('Older stacks, ready to close out first')}
            {rows([...olderGrouped.ready, ...olderGrouped.inProgress, ...olderGrouped.shared, ...olderGrouped.notMine], olderOpen)}
          </Stack>
        </Collapsible>
      )}
      {noBase.length > 0 && (
        <Text size="xs" muted>
          {`No base branch found on origin for ${noBase.join(', ')}, so its stacks aren't sorted by who wrote them. ${SET_BASE}`}
        </Text>
      )}
      {unmatched.length > 0 && (
        <Text size="xs" muted>
          {`Your git email (user.email) matches no commit in ${unmatched.join(', ')}, so its stacks aren't sorted by who wrote them. Add your other emails in Settings, under Stacked PRs.`}
        </Text>
      )}
      <Text size="xs" muted>
        Stacks with a local branch or a workspace. PR states come from each repo's host.
      </Text>
    </Stack>
  )
}

/**
 * A shared stack asks whose it is until the person says; a claimed one says what they said, with Undo.
 * Stacks the commits settle (yours, or none of yours) show nothing here.
 */
function Ownership({
  stack,
  claims,
  onClaim
}: {
  stack: Extract<StackView, { kind: 'stack' }>
  claims: Claims
  onClaim?: (key: string, claim: Claims[string] | null) => unknown
}) {
  const claim = claims[stack.key]
  const shared = ownership({ key: stack.key, authors: stack.authors }) === 'shared'
  if (!shared || !stack.authors) return null
  const split = authorSplit(stack.authors)
  if (claim) {
    return (
      <Row justify="between" align="center">
        <Text size="sm" muted>{`Claimed as ${claim === 'mine' ? 'yours' : 'not yours'}. ${split}`}</Text>
        <Button size="sm" variant="ghost" onPress={() => onClaim?.(stack.key, null)}>
          Undo
        </Button>
      </Row>
    )
  }
  return (
    <Callout tone="warning" title="Shared">
      <Stack gap="sm">
        <Text size="sm">{`${split} Whose is it?`}</Text>
        <Row gap="sm">
          <Button size="sm" variant="outline" onPress={() => onClaim?.(stack.key, 'mine')}>
            Mine
          </Button>
          <Button size="sm" variant="outline" onPress={() => onClaim?.(stack.key, 'not-mine')}>
            Not mine
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function Body({
  current,
  prs,
  progress,
  actions
}: {
  current: StackView | null
  prs: PrsView | null
  progress: Record<string, ProgressEvent>
  actions: Actions
}) {
  if (!current) return <Spinner label="Reading the stack" />
  if (current.kind === 'none') return <EmptyState icon="layers" {...NONE_TEXT[current.reason]} />
  if (current.kind === 'gone') {
    return <EmptyState icon="branch" title={`${current.key} is gone`} description="No local repo has its branches any more." />
  }
  if (current.kind === 'standalone') {
    return (
      <EmptyState
        icon="branch"
        title="No stack found"
        description={`Stacks are found by name, like PROJ-1_1, PROJ-1_2. ${current.branch} doesn't follow that pattern.`}
      />
    )
  }
  return (
    <Stack gap="md">
      <Ownership stack={current} claims={actions.claims ?? {}} onClaim={actions.onClaim} />
      <Warnings entries={current.entries} defaultBranch={current.defaultBranch} prs={prs} actions={actions} />
      <StackRows
        stack={current}
        prs={prs}
        progress={progress}
        agent={actions.agent}
        onOpenAgent={actions.onOpenAgent}
        actions={actions}
      />
      <PrsStatus prs={prs} />
      {current.defaultBranch === null && (
        <Text size="xs" muted>
          {`No base branch found on origin. ${SET_BASE}`}
        </Text>
      )}
    </Stack>
  )
}
