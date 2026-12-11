// `orca plugin check` renders the panel once per scenario, with the worker on a fresh host.
// `this-repo` points the focused workspace at the orca-stacked-prs checkout itself (on a stacked branch).
// `all-merged` answers the panel's requests directly: every PR merged, so Close out takes Restack's place.
// `list` focuses a workspace on develop, so the panel opens on every stack.
// `connect-bitbucket` and `bitbucket-rejected` show Connect Bitbucket on a stack with no working token.
// `stack-prs` and `two-repos` are the listing's stacks (`npm run shots`): open PRs with CI, and a ticket across two repos.
import { fileURLToPath } from 'node:url'
import { defineCheck } from 'orca/testing'
import type { PrsView } from './protocol'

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

/** A branch of a stack still under review, for the listing's scenarios. */
const open = (key: string, position: number, overrides: Partial<ReturnType<typeof entry>> = {}) => ({
  ...entry(position),
  branch: `${key}_${position}`,
  parent: position === 1 ? 'develop' : `${key}_${position - 1}`,
  onOrigin: true,
  inDefault: false,
  merged: false,
  ...overrides
})
type Rollup = 'SUCCESSFUL' | 'INPROGRESS' | 'FAILED'
const openPr = (repo: string, id: number, destination: string, rollup: Rollup, draft = false) => ({
  id,
  url: `https://github.com/acme/${repo}/pull/${id}`,
  title: `PR ${id}`,
  state: 'OPEN' as const,
  draft,
  destination,
  sourceCommit: null,
  ci: { rollup, url: `https://github.com/acme/${repo}/actions` },
  host: 'GitHub' as const
})
const keyed = (key: string, repo: string, repos: string[], current: string, entries: ReturnType<typeof open>[]) => ({
  kind: 'stack' as const,
  key,
  current,
  defaultBranch: 'develop',
  fetchedAt: Date.now(),
  ticketUrl: null,
  repo,
  repos,
  entries
})

/** A stack on Bitbucket whose PRs read as `prs`, for Connect Bitbucket's states. */
const onBitbucket = (prs: PrsView) => ({
  capabilities: ['workspace:read', 'storage:own'],
  requests: {
    'stack.get': () => keyed('APP-57', 'storefront', ['storefront'], 'APP-57_2', [open('APP-57', 1), open('APP-57', 2)]),
    'prs.get': () => prs
  }
})

export default defineCheck({
  'stack-prs': {
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () =>
        keyed('APP-51', 'catalog', ['catalog'], 'APP-51_3', [
          open('APP-51', 1, { ahead: 3 }),
          open('APP-51', 2, { ahead: 2 }),
          open('APP-51', 3, { ahead: 1, behind: 1 })
        ]),
      'prs.get': () => ({
        kind: 'ok',
        host: 'GitHub',
        byBranch: {
          'APP-51_1': openPr('catalog', 301, 'develop', 'SUCCESSFUL'),
          'APP-51_2': openPr('catalog', 302, 'APP-51_1', 'INPROGRESS'),
          'APP-51_3': openPr('catalog', 303, 'APP-51_2', 'FAILED', true)
        }
      })
    }
  },
  'two-repos': {
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': ({ repo }: { repo?: string }) =>
        repo === 'catalog'
          ? keyed('APP-42', 'catalog', ['catalog', 'dashboard'], 'APP-42_1', [open('APP-42', 1, { ahead: 2 })])
          : keyed('APP-42', 'dashboard', ['catalog', 'dashboard'], 'APP-42_3', [
              open('APP-42', 2, { parent: 'develop', parentReason: 'default', ahead: 4 }),
              open('APP-42', 3, { ahead: 2, needsPush: true })
            ]),
      'prs.get': () => ({
        kind: 'ok',
        host: 'GitHub',
        byBranch: { 'APP-42_2': openPr('dashboard', 88, 'develop', 'SUCCESSFUL') }
      }),
      'stacks.status': () => ({
        kind: 'ok',
        open: 2,
        merged: 0,
        declined: 0,
        none: 1,
        repos: [
          { repo: 'catalog', kind: 'ok', open: 1, merged: 0, declined: 0, none: 0 },
          { repo: 'dashboard', kind: 'ok', open: 1, merged: 0, declined: 0, none: 1 }
        ]
      })
    }
  },
  'connect-bitbucket': onBitbucket({ kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' }),
  'bitbucket-rejected': onBitbucket({ kind: 'unavailable', reason: 'rejected', host: 'Bitbucket', message: 'Bitbucket rejected the saved token.' }),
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
  },
  list: {
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stacks.list': () => ({
        stacks: [
          { key: 'APP-42', repos: ['catalog', 'dashboard'], branches: ['APP-42_1', 'APP-42_2', 'APP-42_3'], workspaces: 3, focused: false, lastCommitAt: Date.now(), authors: { mine: 3, others: [] }, perRepo: [{ repo: 'catalog', branches: 1, unpushed: 0, workspaces: 1 }, { repo: 'dashboard', branches: 2, unpushed: 0, workspaces: 2 }] },
          { key: 'APP-51', repos: ['catalog'], branches: ['APP-51_1', 'APP-51_2', 'APP-51_3'], workspaces: 1, focused: true, lastCommitAt: Date.now(), authors: { mine: 3, others: [] }, perRepo: [{ repo: 'catalog', branches: 3, unpushed: 0, workspaces: 1 }] },
          { key: 'fix-tax', repos: ['storefront'], branches: ['fix-tax_1', 'fix-tax_2'], workspaces: 0, focused: false, lastCommitAt: Date.now() - 90 * 86_400_000, authors: { mine: 2, others: [] }, perRepo: [{ repo: 'storefront', branches: 2, unpushed: 0, workspaces: 0 }] },
          { key: 'APP-53', repos: ['payments'], branches: ['APP-53_1', 'APP-53_2'], workspaces: 1, focused: false, lastCommitAt: Date.now(), authors: { mine: 2, others: [{ name: 'Dana Reyes', commits: 4 }] }, perRepo: [{ repo: 'payments', branches: 2, unpushed: 0, workspaces: 1 }] },
          { key: 'OPS-77', repos: ['payments'], branches: ['OPS-77_1', 'OPS-77_2', 'OPS-77_3'], workspaces: 1, focused: false, lastCommitAt: Date.now(), authors: { mine: 0, others: [{ name: 'Dana Reyes', commits: 5 }] }, perRepo: [{ repo: 'payments', branches: 3, unpushed: 0, workspaces: 1 }] }
        ],
        unmatched: []
      }),
      'stacks.status': ({ key }: { key: string }) =>
        key === 'APP-42'
          ? {
              kind: 'ok',
              open: 0,
              merged: 3,
              declined: 0,
              none: 0,
              repos: [
                { repo: 'catalog', kind: 'ok', open: 0, merged: 1, declined: 0, none: 0 },
                { repo: 'dashboard', kind: 'ok', open: 0, merged: 2, declined: 0, none: 0 }
              ]
            }
          : key === 'APP-51'
            ? { kind: 'ok', open: 3, merged: 0, declined: 0, none: 0, repos: [] }
            : { kind: 'ok', open: 0, merged: 0, declined: 0, none: 2, repos: [] }
    }
  }
})
