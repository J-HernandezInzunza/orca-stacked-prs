// The invented machine the listing images are drawn from (`npm run shots`): a few repos and the stacks
// on them, each defined once. Every answer the panel asks for (the list, a stack in a repo, its PRs,
// the counts per repo) is derived from that, so a stack reads the same in every image. A scenario is
// this machine with a different workspace focused, and Bitbucket connected or not yet (the same machine
// before and after connecting). Names are invented: nothing here is a real repo.
import type { CheckScenario } from 'orca/testing'
import type { HostName, PrInfo, PrState } from '../pr-host'
import type { PrsView, RepoStatus, StackAuthors, StackStatus, StackSummary, StackView } from '../protocol'
import type { StackEntry } from '../stack'

type Ci = 'SUCCESSFUL' | 'INPROGRESS' | 'FAILED'
type Pr = { id: number; state: PrState; ci?: Ci; draft?: boolean }
/** `conflicts`: its restack conflicts, so it's the branch Claude Code resolves in the Claude Code images. */
type Branch = { n: number; ahead: number; behind?: number; pushed?: boolean; pr?: Pr; conflicts?: boolean }
type Part = { repo: string; branches: Branch[]; workspaces: number }
type ShowStack = { key: string; parts: Part[]; authors: StackAuthors; daysAgo: number }

const DAY = 86_400_000

/** Each repo's host. storefront is on Bitbucket, which is connected unless a scenario says not yet. */
const HOSTS: Record<string, HostName> = { catalog: 'GitHub', dashboard: 'GitHub', payments: 'GitHub', storefront: 'Bitbucket' }

const MINE = (commits: number): StackAuthors => ({ mine: commits, others: [] })

export const STACKS: ShowStack[] = [
  {
    key: 'APP-38',
    daysAgo: 2,
    authors: MINE(4),
    parts: [
      {
        repo: 'dashboard',
        workspaces: 1,
        branches: [
          { n: 1, ahead: 2, pr: { id: 71, state: 'MERGED' } },
          { n: 2, ahead: 2, pr: { id: 74, state: 'MERGED' } }
        ]
      }
    ]
  },
  {
    key: 'APP-42',
    daysAgo: 0,
    authors: MINE(8),
    parts: [
      { repo: 'catalog', workspaces: 1, branches: [{ n: 1, ahead: 2, pr: { id: 212, state: 'OPEN', ci: 'SUCCESSFUL' } }] },
      {
        repo: 'dashboard',
        workspaces: 1,
        branches: [
          { n: 2, ahead: 4, pr: { id: 88, state: 'OPEN', ci: 'SUCCESSFUL' } },
          { n: 3, ahead: 2, pushed: false }
        ]
      }
    ]
  },
  {
    key: 'APP-51',
    daysAgo: 0,
    authors: MINE(6),
    parts: [
      {
        repo: 'catalog',
        workspaces: 1,
        branches: [
          { n: 1, ahead: 3, pr: { id: 301, state: 'OPEN', ci: 'SUCCESSFUL' } },
          { n: 2, ahead: 2, pr: { id: 302, state: 'OPEN', ci: 'INPROGRESS' } },
          { n: 3, ahead: 1, behind: 1, conflicts: true, pr: { id: 303, state: 'OPEN', ci: 'FAILED', draft: true } }
        ]
      }
    ]
  },
  {
    key: 'APP-57',
    daysAgo: 1,
    authors: MINE(3),
    parts: [{ repo: 'storefront', workspaces: 1, branches: [{ n: 1, ahead: 2, pr: { id: 14, state: 'OPEN', ci: 'SUCCESSFUL' } }, { n: 2, ahead: 1 }] }]
  },
  {
    key: 'APP-53',
    daysAgo: 3,
    authors: { mine: 2, others: [{ name: 'Dana Reyes', commits: 4 }] },
    parts: [{ repo: 'payments', workspaces: 1, branches: [{ n: 1, ahead: 3 }, { n: 2, ahead: 3 }] }]
  },
  {
    key: 'OPS-77',
    daysAgo: 5,
    authors: { mine: 0, others: [{ name: 'Dana Reyes', commits: 5 }] },
    parts: [{ repo: 'payments', workspaces: 1, branches: [{ n: 1, ahead: 2 }, { n: 2, ahead: 2 }, { n: 3, ahead: 1 }] }]
  },
  {
    key: 'fix-tax',
    daysAgo: 90,
    authors: MINE(2),
    parts: [{ repo: 'payments', workspaces: 0, branches: [{ n: 1, ahead: 1 }, { n: 2, ahead: 1 }] }]
  }
]

const branchName = (key: string, n: number) => `${key}_${n}`
const stackOf = (key: string) => STACKS.find((s) => s.key === key)
/** The repo a page opens on: the first; for the focused stack, the repo of its last branch, where work goes on. */
const homePart = (stack: ShowStack) => stack.parts.at(-1)!
const partIn = (stack: ShowStack, repo?: string) => stack.parts.find((p) => p.repo === repo) ?? homePart(stack)

function entries(stack: ShowStack, part: Part, moment: Moment): StackEntry[] {
  return part.branches.map((b, i): StackEntry => {
    const merged = b.pr?.state === 'MERGED'
    const below = part.branches[i - 1]
    // Once Claude Code has resolved it, the branch sits on its parent, rebased here and not pushed.
    const resolved = b.conflicts && moment.claude === 'finished'
    return {
      branch: branchName(stack.key, b.n),
      position: b.n,
      parent: below ? branchName(stack.key, below.n) : 'develop',
      parentReason: below ? 'previous' : 'default',
      local: true,
      onOrigin: b.pushed !== false,
      ahead: b.ahead,
      behind: resolved ? 0 : (b.behind ?? 0),
      worktree: null,
      needsPush: b.pushed === false || !!resolved,
      originOnly: [],
      mergedInto: null,
      inDefault: merged,
      merged
    }
  })
}

function prInfo(stack: ShowStack, part: Part, b: Branch): PrInfo | null {
  if (!b.pr) return null
  const host = HOSTS[part.repo]
  const below = part.branches[part.branches.indexOf(b) - 1]
  const url = host === 'GitHub' ? `https://github.com/acme/${part.repo}/pull/${b.pr.id}` : `https://bitbucket.org/acme/${part.repo}/pull-requests/${b.pr.id}`
  return {
    id: b.pr.id,
    url,
    title: `${branchName(stack.key, b.n)}`,
    state: b.pr.state,
    draft: b.pr.draft === true,
    destination: below ? branchName(stack.key, below.n) : 'develop',
    sourceCommit: null,
    ci: b.pr.ci ? { rollup: b.pr.ci, url: host === 'GitHub' ? `https://github.com/acme/${part.repo}/actions` : `https://bitbucket.org/acme/${part.repo}/pipelines` } : null,
    host
  }
}

/**
 * Whether Bitbucket is connected on this machine yet (gh always is), whether the Atlassian page is open,
 * and where Claude Code is with the focused stack's conflict, if it's been started.
 */
type Moment = { bitbucket: boolean; atlassian: boolean; claude?: 'working' | 'finished' }

function prs(stack: ShowStack, part: Part, moment: Moment): PrsView {
  const host = HOSTS[part.repo]
  if (host === 'Bitbucket' && !moment.bitbucket) return { kind: 'unavailable', reason: 'signed-out', host }
  const byBranch: Record<string, PrInfo> = {}
  for (const b of part.branches) {
    const pr = prInfo(stack, part, b)
    if (pr) byBranch[branchName(stack.key, b.n)] = pr
  }
  return { kind: 'ok', host, byBranch }
}

function repoStatus(stack: ShowStack, part: Part, moment: Moment): RepoStatus {
  const read = prs(stack, part, moment)
  if (read.kind !== 'ok') return { repo: part.repo, kind: 'unavailable', message: `${HOSTS[part.repo]} isn't connected`, reason: 'signed-out', host: HOSTS[part.repo] }
  const count = (state: PrState) => part.branches.filter((b) => b.pr?.state === state).length
  return {
    repo: part.repo,
    kind: 'ok',
    open: count('OPEN'),
    merged: count('MERGED'),
    declined: count('DECLINED'),
    none: part.branches.filter((b) => !b.pr).length,
    host: HOSTS[part.repo]
  }
}

function status(stack: ShowStack, moment: Moment): StackStatus {
  const repos = stack.parts.map((p) => repoStatus(stack, p, moment))
  const unread = repos.find((r) => r.kind === 'unavailable')
  if (unread && unread.kind === 'unavailable') return { kind: 'unavailable', message: unread.message, reason: unread.reason, host: unread.host, repos }
  const sum = (k: 'open' | 'merged' | 'declined' | 'none') => repos.reduce((n, r) => n + (r.kind === 'ok' ? r[k] : 0), 0)
  return { kind: 'ok', open: sum('open'), merged: sum('merged'), declined: sum('declined'), none: sum('none'), host: HOSTS[stack.parts[0].repo], repos }
}

function view(stack: ShowStack, part: Part, now: number, moment: Moment): StackView {
  const list = entries(stack, part, moment)
  return {
    kind: 'stack',
    key: stack.key,
    current: list.at(-1)!.branch,
    defaultBranch: 'develop',
    fetchedAt: now,
    ticketUrl: null,
    authors: stack.authors,
    repo: part.repo,
    repos: stack.parts.map((p) => p.repo),
    entries: list
  }
}

function summary(stack: ShowStack, focus: string | null, now: number): StackSummary {
  return {
    key: stack.key,
    repos: stack.parts.map((p) => p.repo),
    branches: stack.parts.flatMap((p) => p.branches.map((b) => branchName(stack.key, b.n))),
    workspaces: stack.parts.reduce((n, p) => n + p.workspaces, 0),
    focused: stack.key === focus,
    lastCommitAt: now - stack.daysAgo * DAY,
    authors: stack.authors,
    perRepo: stack.parts.map((p) => ({
      repo: p.repo,
      branches: p.branches.length,
      unpushed: p.branches.filter((b) => b.pushed === false).length,
      workspaces: p.workspaces
    }))
  }
}

/** The workspace the focused stack is checked out in, for the scenarios that need one. */
const WORKSPACE = 'ws-1'

/** Claude Code as the panel keeps it: started on the branches whose restack conflicted, in the stack's repo. */
function agentRecord(stack: ShowStack, claude: 'working' | 'finished') {
  const part = homePart(stack)
  const branches = part.branches.filter((b) => b.conflicts).map((b) => branchName(stack.key, b.n))
  return { terminalId: 'claude-1', branches, state: claude, repo: part.repo }
}

/** Orca telling the panel which workspace is shown: the one the stack's top branch is checked out in. */
function focusEvent(stack: ShowStack) {
  const top = homePart(stack).branches.at(-1)!
  return { event: 'workspace.changed' as const, payload: { context: { workspaceId: WORKSPACE, branch: branchName(stack.key, top.n), displayName: stack.key, terminals: [] } } }
}

/**
 * This machine with the workspace on `focus`'s stack focused, or with none on a stack (the list). Bitbucket
 * is connected unless `bitbucket` is false: the listing's main images show nothing to fix.
 */
export function showcase(focus: string | null, { bitbucket = true, atlassian = false, claude }: Partial<Moment> = {}): CheckScenario {
  const moment = { bitbucket, atlassian, claude }
  const now = Date.now()
  const known = (key: string) => {
    const stack = stackOf(key)
    if (!stack) throw new Error(`The showcase has no ${key}.`)
    return stack
  }
  return {
    capabilities: ['workspace:read', 'storage:own'],
    // The Jira team is set either way; the page itself is open only in its own images.
    storage: { jiraTeam: 'acme', ...(claude && focus && { agents: { [WORKSPACE]: agentRecord(known(focus), claude) } }) },
    ...(atlassian && { persisted: { plugin: { atlassianOpen: true } } }),
    // Claude Code is kept by the workspace that started it, so the panel needs to know which is shown.
    ...(claude && focus && { events: [focusEvent(known(focus))] }),
    requests: {
      'stack.get': (input: { key?: string; repo?: string } | null) => {
        const key = input?.key ?? focus
        if (!key) return { kind: 'standalone', branch: 'develop' }
        const stack = known(key)
        return view(stack, partIn(stack, input?.repo), now, moment)
      },
      'stacks.list': () => ({ stacks: STACKS.map((s) => summary(s, focus, now)), unmatched: [] }),
      'stacks.status': ({ key }: { key: string }) => status(known(key), moment),
      'bitbucket.status': bitbucket ? { state: 'connected', email: 'you@example.com' } : { state: 'signed-out' },
      'prs.get': ({ key, repo }: { key: string; repo?: string }) => {
        const stack = known(key)
        return prs(stack, partIn(stack, repo), moment)
      },
      // A workspace's first look fetches from origin; here there's nothing new.
      'stack.fetch': { ok: true },
      // Claude Code's terminal is still open; Orca says whether it's working or done.
      'agent.alive': { alive: true, state: claude === 'finished' ? 'done' : 'working' },
      'repo.clean': { clean: claude === 'finished' }
    }
  }
}
