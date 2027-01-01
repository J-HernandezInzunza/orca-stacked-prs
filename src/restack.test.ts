// Restack and Push against real git repos (see testing/fixture.ts). Pushes go to the fixture's bare origin.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { push, restack, type ProgressEvent } from './restack'
import { discoverStack, runGit } from './stack'
import { changeOnOrigin, inOneSecond, makeFixture, makeStack, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const isAncestor = (a: string, b: string) => {
  try {
    f.git('merge-base', '--is-ancestor', a, b)
    return true
  } catch {
    return false
  }
}
const entries = async () => {
  const result = await discoverStack(runGit, f.repo)
  if (result.kind !== 'stack') throw new Error(result.kind)
  return result.entries
}

/** A three-branch stack where _1 got a review fix after _2 and _3 were made; ends on _2. */
function behindStack() {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  f.git('checkout', '-q', 'PROJ-1_2')
}

test('re-chains every branch onto the one below and returns to the branch you were on', async () => {
  behindStack()
  const first = f.git('rev-parse', 'PROJ-1_1')
  const result = await restack(runGit, f.repo)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'] })
  assert.ok(isAncestor('PROJ-1_1', 'PROJ-1_2'), '_2 sits on _1')
  assert.ok(isAncestor('PROJ-1_2', 'PROJ-1_3'), '_3 sits on _2')
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_2')
  assert.deepEqual(
    (await entries()).map((e) => [e.branch, e.behind, e.ahead]),
    [
      ['PROJ-1_1', 0, 2],
      ['PROJ-1_2', 0, 1],
      ['PROJ-1_3', 0, 1]
    ]
  )
  // _1 never moves onto develop: that's Update from develop.
  assert.equal(f.git('rev-parse', 'PROJ-1_1'), first)
})

test('nothing to do when no branch is behind', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  assert.deepEqual(await restack(runGit, f.repo), { kind: 'done', moved: [] })
})

test('refuses with uncommitted changes, and leaves them alone', async () => {
  behindStack()
  writeFileSync(join(f.repo, 'dirty.txt'), 'x')
  const result = await restack(runGit, f.repo)
  assert.equal(result.kind === 'refused' && result.reason, 'dirty')
  assert.ok(!isAncestor('PROJ-1_1', 'PROJ-1_2'), 'nothing moved')
})

test('a stack branch that is only on origin gets a local copy, which moves with the rest', async () => {
  behindStack()
  f.git('branch', '-q', '-D', 'PROJ-1_3')
  assert.deepEqual(await restack(runGit, f.repo), { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'] })
  assert.ok(isAncestor('PROJ-1_2', 'PROJ-1_3'))
})

test('a conflict aborts, leaves the repo clean and on the starting branch', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  // _1 and _2 both change the same file after the split.
  f.git('checkout', '-q', 'PROJ-1_1')
  writeFileSync(join(f.repo, 'PROJ-1-2'), 'from _1')
  f.git('add', 'PROJ-1-2')
  f.git('commit', '-q', '-m', 'clash')
  const before = f.git('rev-parse', 'PROJ-1_2')
  const result = await restack(runGit, f.repo)
  assert.equal(result.kind, 'conflict')
  assert.deepEqual(result.kind === 'conflict' && result.redo, {
    branches: ['PROJ-1_2'],
    steps: [{ branch: 'PROJ-1_2', onto: 'PROJ-1_1', upstream: f.git('rev-parse', 'PROJ-1_1~1') }],
    current: 'PROJ-1_1'
  })
  assert.equal(f.git('rev-parse', 'PROJ-1_2'), before, '_2 untouched')
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_1')
})

test('push sends only branches that differ from origin, with a lease', async () => {
  behindStack()
  await restack(runGit, f.repo)
  f.git('checkout', '-q', '-b', 'PROJ-1_4', 'PROJ-1_3')
  f.commit('new-top')
  const result = await push(runGit, f.repo)
  assert.deepEqual(result, { pushed: ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3', 'PROJ-1_4'], failed: [] })
  for (const b of ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3', 'PROJ-1_4']) {
    assert.equal(f.git('rev-parse', `refs/remotes/origin/${b}`), f.git('rev-parse', b), b)
  }
  assert.deepEqual(await push(runGit, f.repo), { pushed: [], failed: [] })
})

test('push refuses to overwrite a branch someone else moved on origin', async () => {
  behindStack()
  await restack(runGit, f.repo)
  // Someone else force-pushed _3 (here: _1's tip) after our last fetch. Our origin/PROJ-1_3 stays stale.
  const seen = f.git('rev-parse', 'refs/remotes/origin/PROJ-1_3')
  f.git('push', '-q', '--force', 'origin', 'PROJ-1_1:refs/heads/PROJ-1_3')
  f.git('update-ref', 'refs/remotes/origin/PROJ-1_3', seen)
  const result = await push(runGit, f.repo)
  assert.deepEqual(result.failed.map((x) => x.branch), ['PROJ-1_3'])
  assert.ok(result.pushed.includes('PROJ-1_2'))
})

/** Someone else lands work on origin's develop that this clone hasn't fetched; ends back on `branch`. */
function moveDevelopOnOrigin(branch: string, land: () => void) {
  const seen = f.git('rev-parse', 'refs/remotes/origin/develop')
  f.git('checkout', '-q', 'develop')
  f.git('reset', '-q', '--hard', 'refs/remotes/origin/develop')
  land()
  f.git('push', '-q', 'origin', 'develop')
  f.git('reset', '-q', '--hard', seen)
  f.git('update-ref', 'refs/remotes/origin/develop', seen)
  f.git('checkout', '-q', branch)
}

test('push with checkBase fetches first and pushes nothing when develop moved past the stack base', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.commit('review-fix')
  moveDevelopOnOrigin('PROJ-1_2', () => f.commit('someone-elses-merge'))

  const checked = await push(runGit, f.repo, undefined, { checkBase: true })
  assert.deepEqual(checked, {
    pushed: [],
    failed: [],
    staleBase: { branch: 'PROJ-1_1', defaultBranch: 'develop', behind: 1 }
  })
  assert.notEqual(f.git('rev-parse', 'refs/remotes/origin/PROJ-1_2'), f.git('rev-parse', 'PROJ-1_2'), 'not pushed')

  // Push anyway skips the check.
  assert.deepEqual(await push(runGit, f.repo), { pushed: ['PROJ-1_2'], failed: [] })
})

test('push with checkBase counts against develop itself, so a merged parent still on origin hides nothing', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.commit('review-fix')
  // _1 merged with a merge commit and origin keeps its branch. _2 sits on _1's old tip, so only counting
  // against develop itself shows it's behind.
  moveDevelopOnOrigin('PROJ-1_2', () => f.git('merge', '-q', '--no-ff', '-m', 'Merged in PROJ-1_1', 'PROJ-1_1'))
  const checked = await push(runGit, f.repo, undefined, { checkBase: true })
  assert.deepEqual(checked.staleBase, { branch: 'PROJ-1_2', defaultBranch: 'develop', behind: 1 })
  assert.deepEqual(checked.pushed, [])
})

test('push with checkBase pushes as usual when develop has not moved', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.commit('review-fix')
  assert.deepEqual(await push(runGit, f.repo, undefined, { checkBase: true }), { pushed: ['PROJ-1_2'], failed: [] })
})

test('reports progress: every moved branch rebasing, then rebased with old and new tips', async () => {
  behindStack()
  const events: ProgressEvent[] = []
  const before = f.git('rev-parse', '--short=7', 'PROJ-1_2')
  await restack(runGit, f.repo, (e) => events.push(e))
  assert.deepEqual(
    events.map((e) => [e.branch, e.phase]),
    [
      ['PROJ-1_2', 'rebasing'],
      ['PROJ-1_2', 'rebased'],
      ['PROJ-1_3', 'rebasing'],
      ['PROJ-1_3', 'rebased']
    ]
  )
  const rebased = events.find((e) => e.branch === 'PROJ-1_2' && e.phase === 'rebased')
  assert.equal(rebased?.from, before)
  assert.equal(rebased?.to, f.git('rev-parse', '--short=7', 'PROJ-1_2'))
})

test('reports progress for each push in order, bottom up, with origin old and new tips', async () => {
  behindStack()
  await restack(runGit, f.repo)
  const events: ProgressEvent[] = []
  const origin2 = f.git('rev-parse', '--short=7', 'refs/remotes/origin/PROJ-1_2')
  await push(runGit, f.repo, (e) => events.push(e))
  assert.deepEqual(
    events.map((e) => [e.branch, e.phase]),
    [
      ['PROJ-1_1', 'pushing'],
      ['PROJ-1_1', 'pushed'],
      ['PROJ-1_2', 'pushing'],
      ['PROJ-1_2', 'pushed'],
      ['PROJ-1_3', 'pushing'],
      ['PROJ-1_3', 'pushed']
    ]
  )
  const second = events.find((e) => e.branch === 'PROJ-1_2' && e.phase === 'pushed')
  assert.equal(second?.from, origin2)
  assert.equal(second?.to, f.git('rev-parse', '--short=7', 'PROJ-1_2'))
})

test('a conflict marks the branches it was moving as failed', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  writeFileSync(join(f.repo, 'PROJ-1-2'), 'from _1')
  f.git('add', 'PROJ-1-2')
  f.git('commit', '-q', '-m', 'clash')
  const events: ProgressEvent[] = []
  await restack(runGit, f.repo, (e) => events.push(e))
  assert.deepEqual(events.map((e) => [e.branch, e.phase]), [['PROJ-1_2', 'rebasing'], ['PROJ-1_2', 'failed']])
})

test('restack leaves merged branches out: the lowest unmerged branch is the base', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  // _1 merged into develop with a merge commit; then _2 gets a review fix that _3 lacks.
  f.git('checkout', '-q', 'develop')
  f.git('merge', '-q', '--no-ff', '-m', 'Merge PROJ-1_1', 'PROJ-1_1')
  f.git('push', '-q', 'origin', 'develop')
  f.git('checkout', '-q', 'PROJ-1_2')
  f.commit('review-fix-2')
  const result = await restack(runGit, f.repo)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_3'] })
  assert.ok(isAncestor('PROJ-1_2', 'PROJ-1_3'))
})


test('a branch that skips a gap restacks onto the branch below it, unless its PR targets the gap', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('PROJ-1-3')
  f.git('push', '-q', '-u', 'origin', 'PROJ-1_3')
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  f.git('checkout', '-q', 'PROJ-1_3')
  const pr = (destination: string) => ({
    kind: 'ok' as const,
    byBranch: { 'PROJ-1_3': { id: 3, url: 'u', title: 't', state: 'OPEN' as const, draft: true, destination, sourceCommit: null, host: 'Bitbucket' as const } }
  })

  const before = f.git('rev-parse', 'PROJ-1_3')
  const refused = await restack(runGit, f.repo, undefined, pr('PROJ-1_2'))
  assert.equal(refused.kind === 'refused' && refused.reason, 'missing-parent')
  assert.match(refused.kind === 'refused' ? refused.detail : '', /PROJ-1_3/)
  assert.equal(f.git('rev-parse', 'PROJ-1_3'), before, 'nothing moved')

  const done = await restack(runGit, f.repo, undefined, pr('PROJ-1_1'))
  assert.deepEqual(done, { kind: 'done', moved: ['PROJ-1_3'] })
  assert.ok(isAncestor('PROJ-1_1', 'PROJ-1_3'), '_3 sits on _1 again')
})

/** Commits `file` as "wip", like every other one of these. */
function wip(file: string, text = file) {
  writeFileSync(join(f.repo, file), text)
  f.git('add', file)
  f.git('commit', '-q', '-m', 'wip')
}
const filesOf = (branch: string) => f.git('ls-tree', '--name-only', branch).split('\n')

test('two commits with the same author, second and message are still two', async () => {
  f = makeFixture()
  inOneSecond(() => {
    f.git('checkout', '-q', '-b', 'PROJ-1_1')
    wip('one')
    f.git('checkout', '-q', '-b', 'PROJ-1_2', 'develop')
    wip('two')
  })
  assert.equal((await restack(runGit, f.repo)).kind, 'done')
  assert.ok(isAncestor('PROJ-1_1', 'PROJ-1_2'))
  assert.deepEqual(filesOf('PROJ-1_2'), ['base', 'one', 'two'])
})

test('two that change the same file are a conflict to solve, not one left out', async () => {
  f = makeFixture()
  inOneSecond(() => {
    f.git('checkout', '-q', '-b', 'PROJ-1_1')
    wip('notes', 'one')
    f.git('checkout', '-q', '-b', 'PROJ-1_2', 'develop')
    wip('notes', 'two')
  })
  assert.equal((await restack(runGit, f.repo)).kind, 'conflict')
  assert.equal(f.git('show', 'PROJ-1_2:notes'), 'two')
})

test('they are still two once one of them was amended', async () => {
  f = makeFixture()
  inOneSecond(() => {
    f.git('checkout', '-q', '-b', 'PROJ-1_2')
    wip('two')
    f.git('checkout', '-q', '-b', 'PROJ-1_1', 'develop')
    wip('one')
  })
  writeFileSync(join(f.repo, 'one'), 'amended')
  f.git('commit', '-q', '-a', '--amend', '--no-edit')
  assert.equal((await restack(runGit, f.repo)).kind, 'done')
  assert.deepEqual(filesOf('PROJ-1_2'), ['base', 'one', 'two'])
})

test("so is a branch's own one on top of its parent's, when that is amended", async () => {
  f = makeFixture()
  // Both change `notes`, far enough apart not to conflict.
  const notes = (first: string, last: string) => [first, ...'abcdefgh', last].join('\n')
  inOneSecond(() => {
    f.git('checkout', '-q', '-b', 'PROJ-1_1')
    wip('notes', notes('one', ''))
    f.git('checkout', '-q', '-b', 'PROJ-1_2')
    wip('notes', notes('one', 'two'))
  })
  f.git('checkout', '-q', 'PROJ-1_1')
  writeFileSync(join(f.repo, 'notes'), notes('amended', ''))
  f.git('commit', '-q', '-a', '--amend', '--no-edit')
  assert.equal((await restack(runGit, f.repo)).kind, 'done')
  assert.equal(f.git('show', 'PROJ-1_2:notes'), notes('amended', 'two'))
  assert.equal(f.git('rev-list', '--count', 'PROJ-1_1..PROJ-1_2'), '1', "the parent's old one is left behind")
})

test("Push holds for a commit on origin that only looks like one of yours", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  inOneSecond(() => {
    changeOnOrigin(f, 'PROJ-1_1', () => wip('theirs'))
    wip('yours')
  })
  const pushed = await push(runGit, f.repo)
  assert.deepEqual(pushed.held?.map(({ commits }) => commits.length), [1])
})
