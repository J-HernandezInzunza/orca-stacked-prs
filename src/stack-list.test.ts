import { assert, test } from 'orca/testing'
import type { StackStatus, StackSummary } from './protocol'
import { groupStacks, ownership, readyToCloseOut, repoLine, splitByAge, splitLabel, stackMeta, statusBadges } from './stack-list'

const summary = (key: string, overrides: Partial<StackSummary> = {}): StackSummary => ({
  key,
  repos: ['api'],
  branches: [`${key}_1`, `${key}_2`],
  workspaces: 1,
  focused: false,
  lastCommitAt: Date.now(),
  authors: { mine: 2, others: [] },
  perRepo: [{ repo: 'api', branches: 2, unpushed: 0, workspaces: 1 }],
  ...overrides
})
const dana = (commits: number) => ({ name: 'Dana Reyes', commits })
const ok = (counts: Partial<Omit<Extract<StackStatus, { kind: 'ok' }>, 'kind'>>): StackStatus => ({
  kind: 'ok',
  open: 0,
  merged: 0,
  declined: 0,
  none: 0,
  repos: [],
  ...counts
})

test('ready to close out only when every branch has a merged or declined PR', () => {
  assert.equal(readyToCloseOut(ok({ merged: 2 })), true)
  assert.equal(readyToCloseOut(ok({ merged: 1, declined: 1 })), true)
  assert.equal(readyToCloseOut(ok({ merged: 1, open: 1 })), false)
  assert.equal(readyToCloseOut(ok({ merged: 1, none: 1 })), false, 'a branch without a PR may still be on its way')
  assert.equal(readyToCloseOut(ok({})), false)
  assert.equal(readyToCloseOut({ kind: 'unavailable', message: 'x' }), false)
  assert.equal(readyToCloseOut(undefined), false)
})

test("a stack's badge counts closed-unmerged PRs in their host's word", () => {
  const texts = (status: StackStatus) => statusBadges(status)?.map((b) => b.text)
  assert.deepEqual(texts(ok({ merged: 1, declined: 1, host: 'Bitbucket' })), ['ready to close out'])
  assert.deepEqual(texts(ok({ open: 1, declined: 2, host: 'Bitbucket' })), ['1 open', '2 declined'])
  assert.deepEqual(texts(ok({ open: 1, declined: 2, host: 'GitHub' })), ['1 open', '2 closed'])
})

test("a stack whose PRs can't be read says why on its pill when the reason is one you can fix", () => {
  const unread = (reason?: 'signed-out' | 'rejected' | 'cli-missing' | 'failed') => statusBadges({ kind: 'unavailable', message: 'x', ...(reason && { reason }) })?.map((b) => b.text)
  assert.deepEqual(unread('signed-out'), ['not connected'])
  assert.deepEqual(unread('rejected'), ['token rejected'])
  assert.deepEqual(unread('cli-missing'), ['gh missing'])
  assert.deepEqual(unread('failed'), ['PRs unknown'])
  assert.deepEqual(unread(), ['PRs unknown'])
})

test('ready stacks group first; the rest, loading ones included, after, each in list order', () => {
  const stacks = [summary('A-1'), summary('B-1'), summary('C-1')]
  const { ready, inProgress } = groupStacks(stacks, { 'B-1': ok({ merged: 2 }), 'C-1': ok({ open: 1 }) })
  assert.deepEqual(ready.map((s) => s.key), ['B-1'])
  assert.deepEqual(inProgress.map((s) => s.key), ['A-1', 'C-1'])
})

test("a stack is yours with only your commits, not yours with none, shared with both; unknown reads as yours", () => {
  assert.equal(ownership(summary('A-1')), 'mine')
  assert.equal(ownership(summary('A-1', { authors: { mine: 0, others: [dana(2)] } })), 'not-mine')
  assert.equal(ownership(summary('A-1', { authors: { mine: 1, others: [dana(2)] } })), 'shared')
  assert.equal(ownership(summary('A-1', { authors: { mine: 0, others: [] } })), 'mine', 'nothing to count: a fresh branch')
  assert.equal(ownership(summary('A-1', { authors: null })), 'mine', "user.email matched nothing: don't guess")
})

test('a claim wins over what the commits say', () => {
  const shared = summary('MIX-1', { authors: { mine: 1, others: [dana(2)] } })
  assert.equal(ownership(shared, { 'MIX-1': 'mine' }), 'mine')
  assert.equal(ownership(shared, { 'MIX-1': 'not-mine' }), 'not-mine')
  assert.equal(ownership(shared, { 'OTHER-1': 'mine' }), 'shared', "another key's claim")
  const groups = groupStacks([shared, summary('MIX-2', { authors: { mine: 1, others: [dana(1)] } })], {}, { 'MIX-1': 'mine', 'MIX-2': 'not-mine' })
  assert.deepEqual(groups.inProgress.map((s) => s.key), ['MIX-1'])
  assert.deepEqual(groups.notMine.map((s) => s.key), ['MIX-2'])
  assert.deepEqual(groups.shared, [])
})

test('shared and not-mine stacks get their own groups, even when ready to close out', () => {
  const stacks = [
    summary('NOT-1', { authors: { mine: 0, others: [dana(3)] } }),
    summary('MIX-1', { authors: { mine: 1, others: [dana(1)] } }),
    summary('A-1')
  ]
  const merged = ok({ merged: 2 })
  const groups = groupStacks(stacks, { 'NOT-1': merged, 'MIX-1': merged, 'A-1': merged })
  assert.deepEqual(groups.ready.map((s) => s.key), ['A-1'])
  assert.deepEqual(groups.inProgress, [])
  assert.deepEqual(groups.shared.map((s) => s.key), ['MIX-1'])
  assert.deepEqual(groups.notMine.map((s) => s.key), ['NOT-1'])
})

test("a row's line says whose stack isn't yours; a shared one's split is first names only", () => {
  assert.equal(stackMeta(summary('A-1', { authors: { mine: 0, others: [dana(3)] } })), 'api · 2 branches · 1 workspace · by Dana Reyes')
  assert.equal(
    stackMeta(summary('A-1', { authors: { mine: 0, others: [dana(3), { name: 'Sam Okafor', commits: 1 }] } })),
    'api · 2 branches · 1 workspace · by Dana Reyes, Sam Okafor'
  )
  assert.equal(stackMeta(summary('A-1', { authors: { mine: 2, others: [dana(4)] } })), 'api · 2 branches · 1 workspace')
  assert.equal(splitLabel({ mine: 2, others: [dana(4), { name: 'Sam Okafor', commits: 1 }] }), 'you 2 · Dana 4 · Sam 1')
})

test("a stack that isn't yours never reads ready to close out: its PRs are only counted", () => {
  assert.deepEqual(statusBadges(ok({ merged: 2 }), false), [{ text: '2 merged', tone: 'success' }])
  assert.deepEqual(statusBadges(ok({ merged: 1, declined: 1, host: 'GitHub' }), false), [
    { text: '1 merged', tone: 'success' },
    { text: '1 closed', tone: 'danger' }
  ])
})

test('a pill per PR state, each in its own tone; one green pill when ready; nothing while loading', () => {
  assert.equal(statusBadges(undefined), null)
  assert.deepEqual(statusBadges(ok({ merged: 2 })), [{ text: 'ready to close out', tone: 'success' }])
  assert.deepEqual(statusBadges(ok({ open: 2, merged: 1, declined: 1, none: 1 })), [
    { text: '2 open', tone: 'accent' },
    { text: '1 merged', tone: 'success' },
    { text: '1 declined', tone: 'danger' },
    { text: '1 without a PR', tone: 'neutral' }
  ])
  assert.deepEqual(statusBadges(ok({ none: 2 })), [{ text: '2 without PRs', tone: 'neutral' }])
  assert.deepEqual(statusBadges({ kind: 'unavailable', message: 'x' }), [{ text: 'PRs unknown', tone: 'neutral' }])
})

test("a row's line names the repo, or how many, its branches, and its workspaces when it has any", () => {
  assert.equal(stackMeta(summary('A-1')), 'api · 2 branches · 1 workspace')
  assert.equal(stackMeta(summary('A-1', { repos: ['api', 'web'], workspaces: 0, branches: ['A-1_1'] })), '2 repos · 1 branch')
})

test('a stack with a workspace, the focus, or a commit in 30 days is recent; the rest fold away', () => {
  const now = Date.UTC(2026, 11, 2)
  const day = 86_400_000
  const stacks = [
    summary('NEW-1', { workspaces: 0, lastCommitAt: now - 29 * day }),
    summary('OLD-1', { workspaces: 0, lastCommitAt: now - 31 * day }),
    summary('WS-1', { workspaces: 1, lastCommitAt: now - 400 * day }),
    summary('HERE-1', { workspaces: 0, focused: true, lastCommitAt: null }),
    summary('BARE-1', { workspaces: 0, lastCommitAt: null })
  ]
  const { recent, older } = splitByAge(stacks, now)
  assert.deepEqual(recent.map((s) => s.key), ['NEW-1', 'WS-1', 'HERE-1'])
  assert.deepEqual(older.map((s) => s.key), ['OLD-1', 'BARE-1'])
})

test("a stack in two repos has a line per repo: its branches, how many aren't pushed, and its own PR pills", () => {
  const status: StackStatus = {
    kind: 'unavailable',
    message: 'web is not on a known host',
    repos: [
      { repo: 'api', kind: 'ok', open: 0, merged: 1, declined: 0, none: 0 },
      { repo: 'web', kind: 'unavailable', message: 'web is not on a known host' }
    ]
  }
  const api = { repo: 'api', branches: 1, unpushed: 0, workspaces: 1 }
  const web = { repo: 'web', branches: 4, unpushed: 2, workspaces: 0 }
  assert.deepEqual(repoLine(api, status), {
    branches: '1 branch',
    unpushed: null,
    pills: [{ text: '1 merged', tone: 'success' }]
  }, 'counts only: ready to close out is the whole stack\'s to say')
  assert.deepEqual(repoLine(web, status), { branches: '4 branches', unpushed: '2 not pushed', pills: [{ text: 'PRs unknown', tone: 'neutral' }] })
  assert.equal(repoLine(web, undefined).pills, null, 'nothing while its PRs load')
})
