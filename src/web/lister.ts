// Reads every stack for the web panel's list: git first, then each stack's PRs, a few at a time. Like loader.ts, what's on
// screen stays until its replacement is in, and it knows nothing about the page.
import type { PrsUnread, StackStatus, StackSummary } from '../protocol'
import { splitByAge, type Claims } from '../stack-list'

/** What git and the plugin's storage know at once. */
export type Found = { stacks: StackSummary[]; unmatched: string[]; noBase: string[]; claims: Claims }
/** A stack's PRs, when they were read, and the branches they were read for. */
type ReadStatus = { status: StackStatus; at: number; branches: string }

export type Listed = {
  /** Null until the first answer. */
  found: Found | null
  foundAt: number | null
  prs: Record<string, ReadStatus>
  /** Why a stack's last PR read failed. What was read before that stays in `prs`. */
  unread: Record<string, PrsUnread>
  /** The PRs the cards are grouped by. They change when someone comes to the list or presses Refresh, so no card moves by itself. */
  placedBy: Record<string, StackStatus>
  /** The stacks whose PRs are on their way. */
  waitingFor: string[]
  /** Why git couldn't be read. */
  problem: string | null
  since: number | null
  /** Older stacks are folded away, and their PRs aren't read until they're opened. */
  isOlderOpen: boolean
}

export const NOTHING_LISTED: Listed = {
  found: null,
  foundAt: null,
  prs: {},
  unread: {},
  placedBy: {},
  waitingFor: [],
  problem: null,
  since: null,
  isOlderOpen: false
}

export type RememberedList = Pick<Listed, 'found' | 'foundAt' | 'prs' | 'placedBy' | 'isOlderOpen'>
export type ListDeps = {
  readList(): Promise<Found>
  readStatus(key: string): Promise<StackStatus>
  recall(): RememberedList | null
  remember(list: RememberedList): void
  show(listed: Listed): void
}

/** `freshMs`: PRs read more recently than this aren't read again unless Refresh asks, so going back and forth costs nothing. */
export const listTiming = { freshMs: 60_000, retryMs: [5_000, 15_000, 60_000] }
/** Each is a call to a PR host for every repo in the stack. */
const AT_ONCE = 4

export function createLister(deps: ListDeps) {
  let listed: Listed = { ...NOTHING_LISTED, ...deps.recall() }
  /** Bumped by each check, so an answer that a newer check overtook is dropped. */
  let latest = 0
  let failures = 0
  /** What the cards are grouped by next time. */
  let nextPlaces = listed.placedBy
  let next: ReturnType<typeof setTimeout> | undefined
  /** Git changed during a check: look once more after. */
  let again = false
  /** The check on its way reads everything, as Refresh does. */
  let isThorough = false

  function change(changes: Partial<Listed>): void {
    listed = { ...listed, ...changes }
    deps.show(listed)
  }

  /** `isAsked` when someone pressed Refresh: PRs that were just read are then read again too. */
  async function check(isAsked: boolean): Promise<void> {
    const mine = ++latest
    isThorough = isAsked
    clearTimeout(next)
    change({ since: Date.now(), waitingFor: [] })
    try {
      const found = await deps.readList()
      if (mine !== latest) return
      change({ found, foundAt: Date.now(), problem: null, waitingFor: toRead(found, isAsked) })
    } catch (error) {
      if (mine !== latest) return
      change({ problem: message(error), since: null })
      return retry()
    }
    await readAll(mine, [...listed.waitingFor])
    if (mine !== latest) return
    settle(isAsked)
  }

  function toRead({ stacks }: Found, isAsked: boolean): string[] {
    const { recent, older } = splitByAge(stacks, Date.now())
    const isFresh = (stack: StackSummary) => {
      const last = listed.prs[stack.key]
      return !!last && !listed.unread[stack.key] && last.branches === stack.branches.join() && Date.now() - last.at < listTiming.freshMs
    }
    return [...recent, ...(listed.isOlderOpen ? older : [])].filter((stack) => isAsked || !isFresh(stack)).map((stack) => stack.key)
  }

  async function readAll(mine: number, keys: string[]): Promise<void> {
    const readNext = async (): Promise<void> => {
      const key = keys.shift()
      if (key === undefined) return
      const status = await deps.readStatus(key).catch((error): StackStatus => ({ kind: 'unavailable', message: message(error), repos: [] }))
      if (mine !== latest) return
      const waitingFor = listed.waitingFor.filter((other) => other !== key)
      const { [key]: _, ...unread } = listed.unread
      if (status.kind === 'unavailable') change({ waitingFor, unread: { ...unread, [key]: status } })
      else change({ waitingFor, unread, prs: { ...listed.prs, [key]: { status, at: Date.now(), branches: branchesOf(key) } } })
      return readNext()
    }
    await Promise.all(Array.from({ length: AT_ONCE }, readNext))
  }

  const branchesOf = (key: string) => listed.found?.stacks.find((stack) => stack.key === key)?.branches.join() ?? ''

  /** The check is over: stacks that are gone are forgotten, and after Refresh the cards take their places. */
  function settle(isAsked: boolean): void {
    const isListed = ([key]: [string, unknown]) => !!listed.found?.stacks.some((stack) => stack.key === key)
    const prs = Object.fromEntries(Object.entries(listed.prs).filter(isListed))
    const unread = Object.fromEntries(Object.entries(listed.unread).filter(isListed))
    nextPlaces = Object.fromEntries(Object.entries(prs).map(([key, { status }]) => [key, status]))
    change({ since: null, prs, unread, ...(isAsked && { placedBy: nextPlaces }) })
    keep()
    if (again) {
      again = false
      return void check(false)
    }
    // The other reasons wait for the person.
    if (Object.values(unread).some(({ reason }) => !reason || reason === 'failed')) retry()
    else failures = 0
  }

  const keep = () => deps.remember({ ...listed, placedBy: nextPlaces })

  function retry(): void {
    const wait = listTiming.retryMs[Math.min(failures++, listTiming.retryMs.length - 1)]
    next = setTimeout(() => void check(false), wait)
  }

  return {
    now: () => listed,
    /** The list is about to come on screen, so the cards can take their places. */
    arrive(): void {
      listed = { ...listed, placedBy: nextPlaces }
    },
    /** It's on screen, or something about its workspaces changed. */
    async check(): Promise<void> {
      if (listed.since === null) await check(false)
      else again = true
    },
    refresh(): void {
      // A quiet check on its way skips what was just read, so this one takes over from it.
      if (listed.since !== null && isThorough) return
      failures = 0
      void check(true)
    },
    /** Opens or folds the older stacks. */
    showOlder(isOlderOpen: boolean): void {
      change({ isOlderOpen })
      keep()
      if (isOlderOpen) void check(false)
    },
    /** The list went off screen: nothing more is read for it. */
    stop(): void {
      latest++
      again = false
      clearTimeout(next)
      listed = { ...listed, since: null, waitingFor: [] }
    }
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
