// Close out's plan: when it's offered, and what happens to each workspace and each copy of a branch.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import type { PrInfo } from './pr-host'
import { gatherRepo, planCloseOut, planForget, type BranchFacts, type RepoFacts, type WorkspaceFacts } from './closeout'
import { runGit } from './stack'
import { changeOnOrigin, makeFixture, makeStack, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const prInfo = (id: number, state: PrInfo['state'], sourceCommit: string | null = null): PrInfo => ({
  id,
  url: 'u',
  title: 't',
  state,
  draft: false,
  destination: 'develop',
  sourceCommit,
  host: 'Bitbucket'
})
const facts = (branch: string, overrides: Partial<BranchFacts> = {}): BranchFacts => ({
  branch,
  localTip: `${branch}-local`,
  originTip: `${branch}-origin`,
  checkedOut: null,
  localInPr: true,
  originInPr: true,
  localExtra: null,
  originExtra: null,
  ...overrides
})
const repo = (name: string, branches: BranchFacts[], prs: Record<string, PrInfo> | null): RepoFacts => ({
  name,
  path: `/repos/${name}`,
  mainPath: `/repos/${name}`,
  defaultBranch: 'develop',
  prs,
  branches
})
const ws = (branch: string, overrides: Partial<WorkspaceFacts> = {}): WorkspaceFacts => ({
  id: `ws-${branch}`,
  path: `/wt/${branch}`,
  folder: `/wt/${branch}`,
  branch,
  repo: 'back',
  main: false,
  dirty: false,
  ...overrides
})

test("isn't offered when a repo's PRs couldn't be read", () => {
  const plan = planCloseOut('APP-1', [repo('back', [facts('APP-1_1')], { 'APP-1_1': prInfo(1, 'MERGED') }), repo('front', [facts('APP-1_2')], null)], [])
  assert.deepEqual(plan, { kind: 'not-offered', reason: 'prs-unavailable', repos: ['front'] })
})

test("isn't offered while any branch, in any repo, has an open PR or none", () => {
  const plan = planCloseOut(
    'APP-1',
    [
      repo('back', [facts('APP-1_1'), facts('APP-1_2')], { 'APP-1_1': prInfo(1, 'MERGED'), 'APP-1_2': prInfo(2, 'OPEN') }),
      repo('front', [facts('APP-1_3')], {})
    ],
    []
  )
  assert.deepEqual(plan, { kind: 'not-offered', reason: 'unfinished', branches: ['APP-1_2', 'APP-1_3'], host: 'Bitbucket' })
})

test('a merged branch: each copy is deleted when its tip is in the PR, kept when it has more', () => {
  const plan = planCloseOut(
    'APP-1',
    [
      repo('back', [facts('APP-1_1'), facts('APP-1_2', { localInPr: false }), facts('APP-1_3', { originInPr: false })], {
        'APP-1_1': prInfo(1, 'MERGED'),
        'APP-1_2': prInfo(2, 'MERGED'),
        'APP-1_3': prInfo(3, 'MERGED')
      })
    ],
    []
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  const [one, two, three] = plan.branches
  assert.deepEqual(one, {
    repo: 'back',
    branch: 'APP-1_1',
    pr: { id: 1, state: 'MERGED', host: 'Bitbucket' },
    local: { action: 'delete', tip: 'APP-1_1-local' },
    origin: { action: 'delete', tip: 'APP-1_1-origin' }
  })
  assert.deepEqual([two.local, two.origin], [{ action: 'keep', reason: 'not-in-pr', tip: 'APP-1_2-local' }, { action: 'delete', tip: 'APP-1_2-origin' }])
  assert.deepEqual([three.local, three.origin], [{ action: 'delete', tip: 'APP-1_3-local' }, { action: 'keep', reason: 'not-in-pr', tip: 'APP-1_3-origin' }])
})

test('a copy that is already gone needs nothing', () => {
  const plan = planCloseOut(
    'APP-1',
    [repo('back', [facts('APP-1_1', { originTip: null }), facts('APP-1_2', { localTip: null })], { 'APP-1_1': prInfo(1, 'MERGED'), 'APP-1_2': prInfo(2, 'MERGED') })],
    []
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  assert.deepEqual(
    plan.branches.map((b) => [b.local, b.origin]),
    [
      [{ action: 'delete', tip: 'APP-1_1-local' }, { action: 'gone' }],
      [{ action: 'gone' }, { action: 'delete', tip: 'APP-1_2-origin' }]
    ]
  )
})

test("each checkout moves off its branch so the branch can go: the main folder to develop, a workspace detached at origin's", () => {
  const at = (path: string, main = false, dirty = false) => ({ checkedOut: { path, main, dirty } })
  const plan = planCloseOut(
    'APP-1',
    [
      repo(
        'back',
        [
          facts('APP-1_1', at('/repos/back', true)),
          facts('APP-1_2', at('/wt/APP-1_2')),
          facts('APP-1_3', at('/wt/APP-1_3', false, true)),
          facts('APP-1_4', at('/elsewhere/APP-1_4'))
        ],
        { 'APP-1_1': prInfo(1, 'MERGED'), 'APP-1_2': prInfo(2, 'MERGED'), 'APP-1_3': prInfo(3, 'MERGED'), 'APP-1_4': prInfo(4, 'MERGED') }
      )
    ],
    [ws('APP-1_2'), ws('APP-1_3', { dirty: true })]
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  assert.deepEqual(
    plan.releases.map((r) => [r.branch, r.path, r.action, r.action === 'release' ? r.to : r.reason]),
    [
      ['APP-1_1', '/repos/back', 'release', 'develop'],
      ['APP-1_2', '/wt/APP-1_2', 'release', 'origin/develop'],
      ['APP-1_3', '/wt/APP-1_3', 'keep', 'uncommitted'],
      ['APP-1_4', '/elsewhere/APP-1_4', 'keep', 'outside-orca']
    ]
  )
  assert.deepEqual(
    plan.branches.map((b) => b.local),
    [
      { action: 'delete', tip: 'APP-1_1-local' },
      { action: 'delete', tip: 'APP-1_2-local' },
      { action: 'keep', reason: 'uncommitted' },
      { action: 'keep', reason: 'outside-orca' }
    ]
  )
})

test("with no default branch on origin, a checkout stays where it is and keeps its branch", () => {
  const plan = planCloseOut(
    'APP-1',
    [{ ...repo('back', [facts('APP-1_1', { checkedOut: { path: '/repos/back', main: true, dirty: false } })], { 'APP-1_1': prInfo(1, 'MERGED') }), defaultBranch: null }],
    []
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  assert.deepEqual(plan.releases.map((r) => r.action === 'keep' && r.reason), ['no-default'])
  assert.deepEqual(plan.branches[0].local, { action: 'keep', reason: 'no-default' })
})

test('a copy kept for commits the PR did not merge says how many', () => {
  const plan = planCloseOut(
    'APP-1',
    [repo('back', [facts('APP-1_1', { localInPr: false, localExtra: 2, originInPr: false, originExtra: 1 })], { 'APP-1_1': prInfo(1, 'MERGED') })],
    []
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  assert.deepEqual(
    [plan.branches[0].local, plan.branches[0].origin],
    [
      { action: 'keep', reason: 'not-in-pr', commits: 2, tip: 'APP-1_1-local' },
      { action: 'keep', reason: 'not-in-pr', commits: 1, tip: 'APP-1_1-origin' }
    ]
  )
})

test('a declined branch is offered for deletion only as an opt-in, even when its tip is in the PR', () => {
  const plan = planCloseOut(
    'APP-1',
    [
      repo('back', [facts('APP-1_1'), facts('APP-1_2'), facts('APP-1_3', { checkedOut: { path: '/wt/APP-1_3', main: false, dirty: false } })], {
        'APP-1_1': prInfo(1, 'MERGED'),
        'APP-1_2': prInfo(2, 'DECLINED'),
        'APP-1_3': prInfo(3, 'DECLINED')
      })
    ],
    []
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  const [, two, three] = plan.branches
  assert.deepEqual(two.pr, { id: 2, state: 'DECLINED', host: 'Bitbucket' })
  assert.deepEqual([two.local, two.origin], [{ action: 'opt-in', tip: 'APP-1_2-local' }, { action: 'opt-in', tip: 'APP-1_2-origin' }])
  assert.deepEqual(three.pr, { id: 3, state: 'DECLINED', host: 'Bitbucket' })
  assert.deepEqual(three.local, { action: 'keep', reason: 'outside-orca' }, "checked out where Orca doesn't list a workspace")
})

test("completes every workspace on the key's branches, in every repo; skips main folders and other keys", () => {
  const plan = planCloseOut(
    'APP-1',
    [repo('back', [facts('APP-1_1')], { 'APP-1_1': prInfo(1, 'MERGED') }), repo('front', [facts('APP-1_2')], { 'APP-1_2': prInfo(2, 'MERGED') })],
    [ws('APP-1_1', { dirty: true }), ws('APP-1_2', { repo: 'front' }), ws('APP-1_1', { id: 'main', main: true }), ws('APP-10_1'), ws('develop')]
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  assert.deepEqual(
    plan.workspaces.map((w) => [w.id, w.repo, w.action, w.dirty]),
    [
      ['ws-APP-1_1', 'back', 'complete', true],
      ['ws-APP-1_2', 'front', 'complete', false],
      ['main', 'back', 'skip', false]
    ]
  )
})

// gatherRepo, against real repos.

const sha = (ref: string) => f.git('rev-parse', ref)

test("gathers each branch's tips and where it's checked out; origin's copy is null once Bitbucket closed it", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'develop')
  const wt = f.worktree('PROJ-1_2')
  f.git('push', '-q', 'origin', ':PROJ-1_1')
  f.git('fetch', '-q', '--prune', 'origin')
  f.git('checkout', '-q', 'PROJ-1_3')

  const facts = await gatherRepo(runGit, { name: 'repo', path: f.repo, key: 'PROJ-1', prs: null })
  assert.equal(facts.mainPath, f.repo)
  assert.deepEqual(
    facts.branches.map((b) => [b.branch, b.localTip, b.originTip, b.checkedOut]),
    [
      ['PROJ-1_1', sha('PROJ-1_1'), null, null],
      ['PROJ-1_2', sha('PROJ-1_2'), sha('PROJ-1_2'), { path: wt, main: false, dirty: false }],
      ['PROJ-1_3', sha('PROJ-1_3'), sha('PROJ-1_3'), { path: f.repo, main: true, dirty: false }]
    ]
  )
  assert.equal(facts.defaultBranch, 'develop')
  writeFileSync(join(wt, 'wip.txt'), 'x')
  const dirty = await gatherRepo(runGit, { name: 'repo', path: f.repo, key: 'PROJ-1', prs: null })
  assert.equal(dirty.branches[1].checkedOut?.dirty, true, 'uncommitted changes in its worktree')
})

test("a tip is in its PR when it's the PR's source commit (short or full) or behind it; not when it has more", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  const merged = sha('PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_2')
  f.commit('after-merge')
  f.git('checkout', '-q', 'develop')
  const prs = {
    'PROJ-1_1': prInfo(1, 'MERGED', merged.slice(0, 12)),
    'PROJ-1_2': prInfo(2, 'MERGED', sha('origin/PROJ-1_2')),
    'PROJ-1_3': prInfo(3, 'MERGED', 'f00dfacef00d')
  }
  const facts = await gatherRepo(runGit, { name: 'repo', path: f.repo, key: 'PROJ-1', prs })
  assert.deepEqual(
    facts.branches.map((b) => [b.branch, b.localInPr, b.originInPr]),
    [
      ['PROJ-1_1', true, true],
      ['PROJ-1_2', false, true],
      ['PROJ-1_3', false, false]
    ],
    "_2 gained a commit after its PR merged; _3's source commit isn't here, so git can't vouch for it"
  )
})

test('a copy whose every change landed in the default branch under other commits is in its PR; one with more counts them', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_2')
  f.commit('second-extra')
  // The PR merged _1 as a rewritten copy (a rebase or squash): its change is on develop, its commit isn't.
  changeOnOrigin(f, 'develop', () => {
    f.commit('teammate-change')
    f.git('cherry-pick', 'refs/heads/PROJ-1_1')
  })
  f.git('checkout', '-q', 'develop')
  const prs = { 'PROJ-1_1': prInfo(1, 'MERGED', 'f00dfacef00d'), 'PROJ-1_2': prInfo(2, 'MERGED', sha('origin/PROJ-1_2')) }
  const facts = await gatherRepo(runGit, { name: 'repo', path: f.repo, key: 'PROJ-1', prs })
  assert.deepEqual(
    facts.branches.map((b) => [b.branch, b.localInPr, b.localExtra]),
    [
      ['PROJ-1_1', true, 0],
      ['PROJ-1_2', false, 2]
    ],
    "_1's change landed under another id; _2 has its own commit and one added after the merge, neither on develop"
  )
})

test('gathers how many commits each local copy has that origin\'s copy lacks; null with no origin copy', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_2')
  f.commit('review-fix')
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('local-only')
  f.git('checkout', '-q', 'develop')
  const facts = await gatherRepo(runGit, { name: 'repo', path: f.repo, key: 'PROJ-1', prs: null })
  assert.deepEqual(
    facts.branches.map((b) => [b.branch, b.localAhead]),
    [
      ['PROJ-1_1', 0],
      ['PROJ-1_2', 1],
      ['PROJ-1_3', null]
    ]
  )
})

// Forget: a stack that isn't yours, off this machine. Its local copies only, never origin's.

test("Forget deletes each local copy that's on origin, keeps one with commits origin lacks, and never plans origin's", () => {
  const plan = planForget(
    'APP-1',
    [
      repo(
        'back',
        [
          facts('APP-1_1', { localAhead: 0 }),
          facts('APP-1_2', { localAhead: 2 }),
          facts('APP-1_3', { originTip: null, localAhead: null, localExtra: 0 }),
          facts('APP-1_4', { originTip: null, localAhead: null, localExtra: 3 }),
          facts('APP-1_5', { localTip: null })
        ],
        null
      )
    ],
    []
  )
  assert.equal(plan.kind, 'plan')
  if (plan.kind !== 'plan') return
  assert.equal(plan.mode, 'forget')
  assert.deepEqual(plan.workspaces, [], 'nothing is marked Completed: the stack is someone else\'s')
  assert.deepEqual(
    plan.branches.map((b) => [b.branch, b.pr, b.local, b.origin]),
    [
      ['APP-1_1', null, { action: 'delete', tip: 'APP-1_1-local' }, { action: 'skip' }],
      ['APP-1_2', null, { action: 'keep', reason: 'not-on-origin', commits: 2, tip: 'APP-1_2-local' }, { action: 'skip' }],
      ['APP-1_3', null, { action: 'delete', tip: 'APP-1_3-local' }, { action: 'skip' }],
      ['APP-1_4', null, { action: 'keep', reason: 'not-on-origin', commits: 3, tip: 'APP-1_4-local' }, { action: 'skip' }]
    ],
    'a branch only on origin has nothing to forget here'
  )
})

test('Forget moves checkouts off the branches as Close out does, and a held checkout keeps its branch', () => {
  const plan = planForget(
    'APP-1',
    [
      repo(
        'back',
        [
          facts('APP-1_1', { localAhead: 0, checkedOut: { path: '/wt/APP-1_1', main: false, dirty: false } }),
          facts('APP-1_2', { localAhead: 0, checkedOut: { path: '/wt/APP-1_2', main: false, dirty: true } })
        ],
        null
      )
    ],
    [ws('APP-1_1'), ws('APP-1_2')]
  )
  if (plan.kind !== 'plan') return assert.fail(plan.kind)
  assert.deepEqual(
    plan.releases.map((r) => [r.branch, r.action]),
    [
      ['APP-1_1', 'release'],
      ['APP-1_2', 'keep']
    ]
  )
  assert.deepEqual(plan.branches[1].local, { action: 'keep', reason: 'uncommitted' })
})

test('only exact <key>_<n> branches are gathered, in stack order', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('branch', 'PROJ-1_10')
  f.git('branch', 'PROJ-10_1')
  f.git('branch', 'PROJ-1_x')
  const facts = await gatherRepo(runGit, { name: 'repo', path: f.repo, key: 'PROJ-1', prs: null })
  assert.deepEqual(facts.branches.map((b) => b.branch), ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_10'])
})
