// Update from develop and fetch, against real git repos whose origin moves after our last fetch.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import type { PrInfo } from './pr-host'
import { fetchOrigin, push, restack, updateFromDefault, type ProgressEvent } from './restack'
import { discoverStack, runGit } from './stack'
import { makeFixture, makeStack, type Fixture } from './testing/fixture'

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

/** Runs `change` on develop, pushes it, then puts our origin/develop back: origin moved, we haven't fetched. */
function moveOriginDevelop(change: () => void) {
  const seen = f.git('rev-parse', 'refs/remotes/origin/develop')
  const back = f.git('branch', '--show-current')
  f.git('checkout', '-q', 'develop')
  f.git('reset', '-q', '--hard', 'refs/remotes/origin/develop')
  change()
  f.git('push', '-q', 'origin', 'develop')
  f.git('update-ref', 'refs/remotes/origin/develop', seen)
  f.git('checkout', '-q', back)
}

test('fetches, then lands the whole stack on the new develop and returns to the starting branch', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'PROJ-1_2')
  moveOriginDevelop(() => f.commit('teammate-change'))
  const events: ProgressEvent[] = []
  const result = await updateFromDefault(runGit, f.repo, null, (e) => events.push(e))
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3'], dropped: [] })
  assert.ok(isAncestor('refs/remotes/origin/develop', 'PROJ-1_1'), '_1 sits on the fetched develop')
  assert.ok(isAncestor('PROJ-1_1', 'PROJ-1_2') && isAncestor('PROJ-1_2', 'PROJ-1_3'), 'chain kept')
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_2')
  assert.deepEqual(
    events.map((e) => `${e.branch} ${e.phase}`),
    ['PROJ-1_1 rebasing', 'PROJ-1_1 rebased', 'PROJ-1_2 rebasing', 'PROJ-1_2 rebased', 'PROJ-1_3 rebasing', 'PROJ-1_3 rebased']
  )
})

test('nothing to do when the stack already sits on the latest develop', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  assert.deepEqual(await updateFromDefault(runGit, f.repo, null), { kind: 'done', moved: [], dropped: [] })
})

test('a parent merged with a merge commit and deleted drops out; the next branch lands on develop', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  moveOriginDevelop(() => f.git('merge', '-q', '--no-ff', '-m', 'Merge PROJ-1_1', 'PROJ-1_1'))
  f.git('push', '-q', 'origin', ':PROJ-1_1')
  f.git('update-ref', 'refs/remotes/origin/PROJ-1_1', f.git('rev-parse', 'PROJ-1_1'))
  f.git('checkout', '-q', 'PROJ-1_2')
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'], dropped: ['PROJ-1_1'] })
  assert.ok(isAncestor('refs/remotes/origin/develop', 'PROJ-1_2'), '_2 sits on develop')
  assert.ok(!f.git('for-each-ref', 'refs/remotes/origin/PROJ-1_1'), 'pruned')
})

test('a merged parent whose branch still exists on origin drops out too', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  moveOriginDevelop(() => f.git('merge', '-q', '--no-ff', '-m', 'Merge PROJ-1_1', 'PROJ-1_1'))
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.equal(result.kind === 'done' && result.dropped?.join(), 'PROJ-1_1')
})

/** `_1` with two commits, then `_2` (and `_3`) with one each, all pushed. */
function makeTwoCommitBottom(count: number) {
  makeStack(f, 'PROJ-1', 1)
  f.commit('PROJ-1-1b')
  f.git('push', '-q', 'origin', 'PROJ-1_1')
  for (let n = 2; n <= count; n++) {
    f.git('checkout', '-q', '-b', `PROJ-1_${n}`)
    f.commit(`PROJ-1-${n}`)
    f.git('push', '-q', '-u', 'origin', `PROJ-1_${n}`)
  }
}

test('a squash of several commits is found by its whole change, from git alone: only the branches above move', async () => {
  f = makeFixture()
  makeTwoCommitBottom(3)
  // Squashed, _1's two commits land as one that matches neither; a teammate's commit lands first.
  moveOriginDevelop(() => {
    f.commit('teammate-change')
    f.git('merge', '-q', '--squash', 'PROJ-1_1')
    f.git('commit', '-q', '-m', 'PROJ-1_1 squashed')
  })
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'], dropped: ['PROJ-1_1'] })
  assert.ok(isAncestor('refs/remotes/origin/develop', 'PROJ-1_2'), '_2 sits on develop')
  assert.equal(f.git('rev-list', '--count', 'refs/remotes/origin/develop..PROJ-1_2'), '1', "only _2's own commit is on top")
  assert.equal(f.git('rev-list', '--count', 'PROJ-1_2..PROJ-1_3'), '1', "only _3's own commit is on _2")

  const stack = await discoverStack(runGit, f.repo)
  assert.ok(stack.kind === 'stack')
  const [one, two] = stack.entries
  assert.ok(one.inDefault && one.merged, '_1 reads merged')
  assert.equal(two.parent, 'develop')
  assert.equal(two.parentReason, 'merged-previous')
  assert.equal(two.behind, 0)
})

/** Squash-merges `_1` into origin's develop after a teammate's commit, without fetching. */
function squashBottomOnOrigin() {
  moveOriginDevelop(() => {
    f.commit('teammate-change')
    f.git('merge', '-q', '--squash', 'PROJ-1_1')
    f.git('commit', '-q', '-m', 'PROJ-1_1 squashed')
  })
}

test('after a squash, Restack leaves the stack on develop rather than putting _1 back under _2', async () => {
  f = makeFixture()
  makeTwoCommitBottom(3)
  squashBottomOnOrigin()
  assert.equal((await updateFromDefault(runGit, f.repo, null)).kind, 'done')
  const tips = ['PROJ-1_2', 'PROJ-1_3'].map((b) => f.git('rev-parse', b))
  assert.deepEqual(await restack(runGit, f.repo), { kind: 'done', moved: [] })
  assert.deepEqual(['PROJ-1_2', 'PROJ-1_3'].map((b) => f.git('rev-parse', b)), tips, 'nothing moved')
  assert.equal(f.git('rev-list', '--count', 'refs/remotes/origin/develop..PROJ-1_2'), '1', "_1's commits stay out")
})

test('after a squash, Push sends the branches above it with nothing to Restack or Update first', async () => {
  f = makeFixture()
  makeTwoCommitBottom(3)
  squashBottomOnOrigin()
  assert.equal((await updateFromDefault(runGit, f.repo, null)).kind, 'done')
  assert.deepEqual(await push(runGit, f.repo, undefined, { checkBase: true }), { pushed: ['PROJ-1_2', 'PROJ-1_3'], failed: [] })
  for (const b of ['PROJ-1_2', 'PROJ-1_3']) assert.equal(f.git('rev-parse', `refs/remotes/origin/${b}`), f.git('rev-parse', b))
})

test('a squashed _1 kept only on origin is still found, and _2 leaves its commits behind', async () => {
  f = makeFixture()
  makeTwoCommitBottom(2)
  squashBottomOnOrigin()
  f.git('branch', '-q', '-D', 'PROJ-1_1')
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_2'], dropped: ['PROJ-1_1'] })
  assert.equal(f.git('rev-list', '--count', 'refs/remotes/origin/develop..PROJ-1_2'), '1', "only _2's own commit is on top")
})

test('a local _1 with a commit added after its squash merge is not read as merged', async () => {
  f = makeFixture()
  makeTwoCommitBottom(2)
  squashBottomOnOrigin()
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('PROJ-1-1-after-merge')
  f.git('checkout', '-q', 'PROJ-1_2')
  const merged: PrInfo = { id: 1, url: 'u', title: 't', state: 'MERGED', draft: false, destination: 'develop', sourceCommit: null, host: 'Bitbucket' }
  const before = f.git('rev-parse', 'PROJ-1_2')
  const result = await updateFromDefault(runGit, f.repo, { kind: 'ok', byBranch: { 'PROJ-1_1': merged } })
  assert.equal(result.kind === 'refused' && result.reason, 'squash-merged')
  assert.equal(f.git('rev-parse', 'PROJ-1_2'), before, 'nothing moved')
})

test("reading a squashed stack again writes no new objects: the check's commit is the same each time", async () => {
  f = makeFixture()
  makeTwoCommitBottom(2)
  squashBottomOnOrigin()
  f.git('fetch', '-q', 'origin')
  const loose = () => f.git('count-objects').split(' ')[0]
  const first = await discoverStack(runGit, f.repo)
  assert.ok(first.kind === 'stack' && first.entries[0].merged, '_1 reads merged')
  const after = loose()
  await discoverStack(runGit, f.repo)
  assert.equal(loose(), after)
})

test('a squash whose change was edited while merging stops the update, whether its branch is kept or deleted', async () => {
  f = makeFixture()
  makeTwoCommitBottom(2)
  // The squash commit carries a change _1 doesn't have, so it isn't _1's whole change.
  moveOriginDevelop(() => {
    f.git('merge', '-q', '--squash', 'PROJ-1_1')
    writeFileSync(join(f.repo, 'fixup-on-merge'), 'x')
    f.git('add', 'fixup-on-merge')
    f.git('commit', '-q', '-m', 'PROJ-1_1 squashed')
  })
  const merged: PrInfo = { id: 1, url: 'u', title: 't', state: 'MERGED', draft: false, destination: 'develop', sourceCommit: null, host: 'Bitbucket' }
  const before = f.git('rev-parse', 'PROJ-1_2')
  const kept = await updateFromDefault(runGit, f.repo, { kind: 'ok', byBranch: { 'PROJ-1_1': merged } })
  assert.equal(kept.kind === 'refused' && kept.reason, 'squash-merged')
  assert.match(kept.kind === 'refused' ? kept.detail : '', /PROJ-1_1/)
  assert.equal(f.git('rev-parse', 'PROJ-1_2'), before, 'nothing moved')

  f.git('push', '-q', 'origin', ':PROJ-1_1')
  f.git('branch', '-q', '-D', 'PROJ-1_1')
  // With _1 gone everywhere, _2 looks like a bottom; its PR still targeting _1 says otherwise.
  const open: PrInfo = { id: 2, url: 'u', title: 't', state: 'OPEN', draft: true, destination: 'PROJ-1_1', sourceCommit: null, host: 'Bitbucket' }
  const deleted = await updateFromDefault(runGit, f.repo, { kind: 'ok', byBranch: { 'PROJ-1_2': open } })
  assert.equal(deleted.kind === 'refused' && deleted.reason, 'missing-parent')
  assert.match(deleted.kind === 'refused' ? deleted.detail : '', /PROJ-1_2[\s\S]*PROJ-1_1[\s\S]*squash/)
  assert.equal(f.git('rev-parse', 'PROJ-1_2'), before, 'nothing moved')
})

test('a one-commit squash lands as the same change, so its branch drops out like a merge', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  moveOriginDevelop(() => {
    f.git('merge', '-q', '--squash', 'PROJ-1_1')
    f.git('commit', '-q', '-m', 'PROJ-1_1 squashed')
  })
  const merged: PrInfo = { id: 1, url: 'u', title: 't', state: 'MERGED', draft: false, destination: 'develop', sourceCommit: null, host: 'Bitbucket' }
  const result = await updateFromDefault(runGit, f.repo, { kind: 'ok', byBranch: { 'PROJ-1_1': merged } })
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_2'], dropped: ['PROJ-1_1'] })
  assert.ok(isAncestor('refs/remotes/origin/develop', 'PROJ-1_2'), '_2 sits on develop')
  assert.equal(f.git('rev-list', '--count', 'refs/remotes/origin/develop..PROJ-1_2'), '1', "only _2's own commit is on top")
})

test('a stack that starts above _1, with its PR on develop, updates like any other', async () => {
  f = makeFixture()
  for (const n of [4, 5]) {
    f.git('checkout', '-q', '-b', `PROJ-1_${n}`)
    f.commit(`PROJ-1-${n}`)
    f.git('push', '-q', '-u', 'origin', `PROJ-1_${n}`)
  }
  moveOriginDevelop(() => f.commit('teammate-change'))
  const open: PrInfo = { id: 4, url: 'u', title: 't', state: 'OPEN', draft: true, destination: 'develop', sourceCommit: null, host: 'Bitbucket' }
  const result = await updateFromDefault(runGit, f.repo, { kind: 'ok', byBranch: { 'PROJ-1_4': open } })
  assert.deepEqual(result.kind === 'done' && result.moved, ['PROJ-1_4', 'PROJ-1_5'])
})

test('refuses before fetching when there are uncommitted changes', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  moveOriginDevelop(() => f.commit('teammate-change'))
  const stale = f.git('rev-parse', 'refs/remotes/origin/develop')
  writeFileSync(join(f.repo, 'dirty.txt'), 'x')
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.equal(result.kind === 'refused' && result.reason, 'dirty')
  assert.equal(f.git('rev-parse', 'refs/remotes/origin/develop'), stale, 'no fetch happened')
})

test('a conflict with the new develop aborts and leaves the repo as it was', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  moveOriginDevelop(() => {
    writeFileSync(join(f.repo, 'PROJ-1-1'), 'develop version')
    f.git('add', 'PROJ-1-1')
    f.git('commit', '-q', '-m', 'clash')
  })
  const before = f.git('rev-parse', 'PROJ-1_1')
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.equal(result.kind, 'conflict')
  assert.equal(f.git('rev-parse', 'PROJ-1_1'), before)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_2')
})

test('fetchOrigin updates origin refs and prunes deleted branches', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  moveOriginDevelop(() => f.commit('teammate-change'))
  f.git('push', '-q', 'origin', ':PROJ-1_2')
  f.git('update-ref', 'refs/remotes/origin/PROJ-1_2', f.git('rev-parse', 'PROJ-1_2'))
  assert.deepEqual(await fetchOrigin(runGit, f.repo), { ok: true })
  const stack = await discoverStack(runGit, f.repo)
  assert.equal(stack.kind === 'stack' && stack.entries.find((e) => e.branch === 'PROJ-1_2')?.onOrigin, false)
  assert.equal(stack.kind === 'stack' && stack.entries.find((e) => e.branch === 'PROJ-1_1')?.behind, 1)
})

test('discovery marks branches already contained in develop', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  f.git('merge', '-q', '--no-ff', '-m', 'Merge PROJ-1_1', 'PROJ-1_1')
  f.git('push', '-q', 'origin', 'develop')
  f.git('checkout', '-q', 'PROJ-1_2')
  const stack = await discoverStack(runGit, f.repo)
  assert.ok(stack.kind === 'stack')
  if (stack.kind !== 'stack') return
  assert.deepEqual(stack.entries.map((e) => [e.branch, e.inDefault]), [
    ['PROJ-1_1', true],
    ['PROJ-1_2', false]
  ])
})

test('push never re-creates a merged branch that origin deleted', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  moveOriginDevelop(() => f.git('merge', '-q', '--no-ff', '-m', 'Merge PROJ-1_1', 'PROJ-1_1'))
  f.git('push', '-q', 'origin', ':PROJ-1_1')
  await updateFromDefault(runGit, f.repo, null)
  const result = await push(runGit, f.repo)
  assert.ok(!result.pushed.includes('PROJ-1_1'), JSON.stringify(result))
  assert.ok(!f.git('ls-remote', '--heads', 'origin', 'PROJ-1_1'), 'still deleted on origin')
  assert.ok(result.pushed.includes('PROJ-1_2'))
})

test('Update lands the stack on the base git config names, and refuses when origin lacks it', async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'trunk')
  f.commit('on-trunk')
  f.git('push', '-q', 'origin', 'trunk')
  f.git('checkout', '-q', 'develop')
  makeStack(f, 'PROJ-1', 2)
  f.git('config', 'stacked-prs.base', 'trunk')
  const result = await updateFromDefault(runGit, f.repo, null)
  assert.equal(result.kind, 'done')
  assert.ok(isAncestor('refs/remotes/origin/trunk', 'PROJ-1_1'))
  assert.ok(isAncestor('PROJ-1_1', 'PROJ-1_2'))

  const tip = f.git('rev-parse', 'PROJ-1_1')
  f.git('config', 'stacked-prs.base', 'trnuk')
  const refused = await updateFromDefault(runGit, f.repo, null)
  assert.equal(refused.kind === 'refused' && refused.reason, 'no-default')
  assert.match(refused.kind === 'refused' ? refused.detail : '', /git config stacked-prs\.base/)
  assert.equal(f.git('rev-parse', 'PROJ-1_1'), tip, 'nothing moved')
  const restacked = await restack(runGit, f.repo)
  assert.equal(restacked.kind === 'refused' && restacked.reason, 'no-default', 'Restack names the base too, not a lost parent')
})
