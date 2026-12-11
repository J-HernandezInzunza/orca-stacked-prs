// `orca plugin check` renders the panel once per scenario, with the worker on a fresh host.
// `this-repo` points the focused workspace at the orca-stacked-prs checkout itself (on a stacked branch).
// `all-merged` answers the panel's requests directly: every PR merged, so Close out takes Restack's place.
// `showcase-*` are one invented machine (testing/showcase.ts) with a different workspace focused: the list,
// a stack with open PRs and CI, a ticket across two repos, the Bitbucket stack before connecting, and the
// Atlassian page before and after connecting, and Claude Code resolving APP-51's conflict, then done.
// The listing images are drawn from them (`npm run shots`), so they agree with each other.
// `bitbucket-rejected` is the showcase's Bitbucket stack with a saved token Bitbucket refuses.
import { fileURLToPath } from 'node:url'
import { defineCheck } from 'orca/testing'
import { showcase } from './testing/showcase'

const repo = fileURLToPath(new URL('..', import.meta.url))
const context = (branch: string) => ({ workspaceId: 'ws', branch, displayName: 'orca-stacked-prs', terminals: [] })
const list = (branch: string) => ({
  workspaces: [{ id: 'ws', kind: 'worktree', name: 'orca-stacked-prs', path: repo, branch, hostId: 'local' }],
  truncated: false
})

const entry = (position: number) => ({
  branch: `PROJ-1_${position}`,
  position,
  parent: position === 1 ? 'develop' : `PROJ-1_${position - 1}`,
  parentReason: position === 1 ? ('default' as const) : ('previous' as const),
  local: true,
  onOrigin: false,
  ahead: 1,
  behind: 0,
  worktree: null,
  needsPush: false,
  originOnly: [],
  mergedInto: null,
  inDefault: true,
  merged: true
})
const mergedPr = (id: number) => ({
  id,
  url: `https://bitbucket.org/ws/repo/pull-requests/${id}`,
  title: `PR ${id}`,
  state: 'MERGED' as const,
  draft: false,
  destination: 'develop',
  sourceCommit: null,
  host: 'Bitbucket' as const
})

export default defineCheck({
  'showcase-list': showcase(null),
  'showcase-stack': showcase('APP-51'),
  'showcase-repos': showcase('APP-42'),
  'showcase-bitbucket': showcase('APP-57', { bitbucket: false }),
  'showcase-atlassian': showcase(null, { bitbucket: false, atlassian: true }),
  'showcase-atlassian-connected': showcase(null, { atlassian: true }),
  'showcase-claude-working': showcase('APP-51', { claude: 'working' }),
  'showcase-claude-finished': showcase('APP-51', { claude: 'finished' }),
  'bitbucket-rejected': (() => {
    const scenario = showcase('APP-57', { bitbucket: false })
    return {
      ...scenario,
      requests: {
        ...scenario.requests,
        'prs.get': { kind: 'unavailable' as const, reason: 'rejected' as const, host: 'Bitbucket' as const, message: 'Bitbucket rejected the saved token.' }
      }
    }
  })(),
  'no-workspace': {
    capabilities: ['workspace:read', 'storage:own'],
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': { projects: [], truncated: false }
    }
  },
  'this-repo': {
    capabilities: ['workspace:read', 'storage:own'],
    results: { 'workspace.readContext': context('first-release_1'), 'workspace.list': list('first-release_1') }
  },
  'all-merged': {
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({
        kind: 'stack',
        key: 'PROJ-1',
        current: 'PROJ-1_2',
        defaultBranch: 'develop',
        fetchedAt: null,
        ticketUrl: null,
        repo: 'orca-stacked-prs',
        repos: ['orca-stacked-prs'],
        entries: [entry(1), entry(2)]
      }),
      'prs.get': () => ({ kind: 'ok', byBranch: { 'PROJ-1_1': mergedPr(1), 'PROJ-1_2': mergedPr(2) } })
    }
  }
})
