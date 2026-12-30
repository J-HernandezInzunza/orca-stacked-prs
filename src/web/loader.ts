// Reads the focused workspace's stack for the web panel: git first, then its PRs and a fetch from origin side by side.
// What's on screen stays until its replacement is in, so a refresh or a failure never empties the page. It knows nothing
// about the page: every change goes out through `show`.
import type { HostName } from '../pr-host'
import type { PrsView, StackView } from '../protocol'

export type Stack = Extract<StackView, { kind: 'stack' }>
export type Prs = Extract<PrsView, { kind: 'ok' }>
export type Part = 'git' | 'prs' | 'origin'
/** Why a part couldn't be read. Only `failed` is worth trying again; the others wait for the person. */
export type Problem = {
  reason: Extract<PrsView, { kind: 'unavailable' }>['reason']
  host?: HostName
  message?: string
}

export type Loaded = {
  /** The focused workspace, or a stack opened from the list (see `opened`); undefined until Orca has said which. */
  workspace: string | null | undefined
  view: StackView | null
  viewReadAt: number | null
  prs: Prs | null
  prsReadAt: number | null
  problems: Partial<Record<Part, Problem>>
  /** The parts on their way. */
  waitingFor: Part[]
  /** When the check on its way began; null when there's none, or it's one nobody asked for. */
  since: number | null
}

export const NOTHING: Loaded = {
  workspace: undefined,
  view: null,
  viewReadAt: null,
  prs: null,
  prsReadAt: null,
  problems: {},
  waitingFor: [],
  since: null
}

export type Remembered = Pick<Loaded, 'view' | 'viewReadAt' | 'prs' | 'prsReadAt'>
export type Deps = {
  readStack(workspace: string | null): Promise<StackView>
  readPrs(stack: Stack): Promise<PrsView>
  fetchOrigin(stack: Stack): Promise<{ ok: true } | { ok: false; message: string }>
  /** What a workspace last showed, so a reopened panel starts with it. */
  recall(workspace: string | null): Remembered | null
  remember(workspace: string | null, shown: Remembered): void
  show(loaded: Loaded): void
}

/** A stack opened from the list stands in for a workspace, under this name. */
export const opened = (key: string) => `stack:${key}`
/** The stack that was opened, or null for a workspace of Orca's. */
export const stackIn = (workspace: string | null | undefined) => (workspace?.startsWith('stack:') ? workspace.slice('stack:'.length) : null)

/** `retryMs`: the waits after one failure, two, and so on. `ciMs`: how often PRs are read while a build runs. */
export const timing = { retryMs: [5_000, 15_000, 60_000], ciMs: 30_000 }

/** A part that answered, but with a reason instead of what was asked for. */
class Unread extends Error {
  problem: Problem
  constructor(problem: Problem) {
    super(problem.message)
    this.problem = problem
  }
}

export function createLoader(deps: Deps) {
  let loaded = NOTHING
  /** Bumped by each check, so an answer that a newer check overtook is dropped. */
  let latest = 0
  let failures = 0
  let next: ReturnType<typeof setTimeout> | undefined
  /** Git changed during a check: read it once more after. */
  let again = false
  /** Workspaces whose origin was fetched since the page opened: the first look at each fetches. */
  const fetched = new Set<string | null>()
  /** Workspaces where an action is moving branches: read halfway, a stack would look broken. */
  const held = new Set<string | null>()

  function change(changes: Partial<Loaded>): void {
    loaded = { ...loaded, ...changes }
    deps.show(loaded)
  }

  /** Reads one part. Its answer replaces the old one; a failure leaves the old one and says why. */
  async function read(mine: number, part: Part, work: () => Promise<Partial<Loaded>>): Promise<void> {
    change({ waitingFor: [...loaded.waitingFor, part] })
    let answer: Partial<Loaded> = {}
    let problem: Problem | undefined
    try {
      answer = await work()
    } catch (error) {
      problem = error instanceof Unread ? error.problem : { reason: 'failed', message: error instanceof Error ? error.message : String(error) }
    }
    if (mine !== latest) return
    const waitingFor = loaded.waitingFor.filter((p) => p !== part)
    change({ ...answer, waitingFor, problems: { ...(answer.problems ?? loaded.problems), [part]: problem } })
  }

  const readGit = (mine: number) =>
    read(mine, 'git', async () => {
      const view = await deps.readStack(loaded.workspace ?? null)
      const viewReadAt = Date.now()
      // Another branch was checked out in the same workspace: the last stack's PRs aren't this one's.
      return isSameStack(loaded.view, view) ? { view, viewReadAt } : { view, viewReadAt, prs: null, prsReadAt: null, problems: {} }
    })

  const readPrs = (mine: number, stack: Stack) =>
    read(mine, 'prs', async () => {
      const prs = await deps.readPrs(stack)
      if (prs.kind === 'unavailable') throw new Unread(prs)
      if (prs.kind === 'none') throw new Unread({ reason: 'failed' })
      return { prs, prsReadAt: Date.now() }
    })

  async function readOrigin(mine: number, stack: Stack): Promise<void> {
    fetched.add(loaded.workspace ?? null)
    await read(mine, 'origin', async () => {
      const result = await deps.fetchOrigin(stack)
      if (!result.ok) throw new Unread({ reason: 'failed', message: result.message })
      return {}
    })
    if (mine === latest && !loaded.problems.origin) await readGit(mine)
  }

  /** `quiet` when nobody asked for it: the page doesn't say it's checking. `gitIsIn` is called once git has answered. */
  async function check(parts: Part[], quiet = false, gitIsIn = () => {}): Promise<void> {
    if (held.has(loaded.workspace ?? null)) return change({})
    const mine = ++latest
    clearTimeout(next)
    change({ waitingFor: [], since: quiet ? null : Date.now() })
    if (parts.includes('git')) await readGit(mine)
    gitIsIn()
    if (mine !== latest) return
    const stack = loaded.view
    if (stack?.kind === 'stack') {
      const needsPrs = parts.includes('prs') || (loaded.prs === null && !loaded.problems.prs)
      const needsOrigin = parts.includes('origin') || !fetched.has(loaded.workspace ?? null)
      await Promise.all([needsPrs && readPrs(mine, stack), needsOrigin && readOrigin(mine, stack)])
    }
    if (mine !== latest) return
    change({ since: null })
    if (loaded.view && loaded.workspace !== undefined) deps.remember(loaded.workspace, loaded)
    plan()
  }

  /** What happens by itself after a check: git once more if it changed, a retry, or a look at a running build. */
  function plan(): void {
    if (again) {
      again = false
      void check(['git'], true)
      return
    }
    const failed = (['git', 'prs', 'origin'] as const).filter((part) => loaded.problems[part]?.reason === 'failed')
    if (failed.length) {
      const wait = timing.retryMs[Math.min(failures++, timing.retryMs.length - 1)]
      next = setTimeout(() => void check(failed), wait)
      return
    }
    failures = 0
    const building = Object.values(loaded.prs?.byBranch ?? {}).some((pr) => pr.ci?.rollup === 'INPROGRESS')
    if (building) next = setTimeout(() => void check(['prs'], true), timing.ciMs)
  }

  return {
    /** What to show from now on, or news about the same one (a terminal opened or closed). */
    focus(workspace: string | null): void {
      if (workspace === loaded.workspace) {
        if (loaded.since === null) void check(['git'], true)
        else again = true
        return
      }
      again = false
      failures = 0
      loaded = { ...NOTHING, workspace, ...deps.recall(workspace) }
      void check(['git', 'prs'])
    },
    refresh(): void {
      if (loaded.since !== null) return
      failures = 0
      void check(['git', 'prs', 'origin'])
    },
    /** Stops reading a workspace while an action runs there. What it returns reads it again, and resolves once git is in. */
    hold(workspace: string | null): () => Promise<void> {
      held.add(workspace)
      if (workspace === loaded.workspace) {
        latest++
        clearTimeout(next)
        // A fetch this cuts short is done again after.
        if (loaded.waitingFor.includes('origin')) fetched.delete(workspace)
        change({ waitingFor: [], since: null })
      }
      return () => {
        held.delete(workspace)
        if (workspace !== loaded.workspace) return Promise.resolve()
        return new Promise((resolve) => void check(['git', 'prs'], false, resolve))
      }
    },
    stop(): void {
      latest++
      clearTimeout(next)
    }
  }
}

function isSameStack(a: StackView | null, b: StackView): boolean {
  return a?.kind === 'stack' && b.kind === 'stack' && a.key === b.key && a.repo === b.repo
}
