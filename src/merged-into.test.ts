// A branch's PR merged into its parent instead of the default branch (APP-33: _4 into _3), and a
// teammate's commit on origin: what Push, Update and Restack do, and the two ways to carry on.
import { afterEach, assert, test } from 'orca/testing'
import type { PrInfo } from './pr-host'
import { foldMerge, keepMerge, push, restack, takeOrigin, undoMerge, updateFromDefault } from './restack'
import { discoverStack, runGit, type StackEntry } from './stack'
import { changeOnOrigin, makeFixture, makeStack, mergeOnOrigin, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const tip = (ref: string) => f.git('rev-parse', ref)
const onOrigin = (branch: string) => !!f.git('ls-remote', 'origin', `refs/heads/${branch}`)
const isAncestor = (a: string, b: string) => {
  try {
    f.git('merge-base', '--is-ancestor', a, b)
    return true
  } catch {
    return false
  }
}
async function entries(): Promise<Record<string, StackEntry>> {
  const result = await discoverStack(runGit, f.repo)
  if (result.kind !== 'stack') throw new Error('not a stack')
  return Object.fromEntries(result.entries.map((e) => [e.branch, e]))
}

/** PROJ-1_1..3; _2's PR merged into _1 on origin, which deleted _2. Checked out on _3, as in APP-33. */
function mergedIntoParent() {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1')
}

test('Push sends nothing while a branch is merged into its parent, overwrite or not', async () => {
  mergedIntoParent()
  const merged = tip('refs/remotes/origin/PROJ-1_1')
  const expected = { pushed: [], failed: [], mergedInto: [{ branch: 'PROJ-1_2', into: 'PROJ-1_1' }] }
  assert.deepEqual(await push(runGit, f.repo, undefined, { checkBase: true }), expected)
  assert.deepEqual(await push(runGit, f.repo, undefined, { overwrite: true }), expected)
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), merged, "origin's merge is untouched")
  assert.ok(!onOrigin('PROJ-1_2'), 'the merged branch is not re-created')
})

test('with no base, the fixes refuse and change nothing, here or on origin', async () => {
  mergedIntoParent()
  f.git('config', 'stacked-prs.base', 'devleop')
  const refs = () => f.git('for-each-ref', '--format=%(refname) %(objectname)')
  const before = [refs(), f.git('ls-remote', 'origin')]
  const fixes: (typeof foldMerge)[] = [keepMerge, undoMerge, foldMerge, takeOrigin]
  for (const fix of fixes) {
    const result = await fix(runGit, f.repo, 'PROJ-1_2', null)
    assert.match(result.ok ? 'ran' : result.message, /^No base branch found on origin\./, fix.name)
  }
  assert.deepEqual([refs(), f.git('ls-remote', 'origin')], before)
})

test('Update and Restack say the branch was merged into its parent, not that it was squash-merged', async () => {
  mergedIntoParent()
  const merged: PrInfo = { id: 2, url: 'u', title: 't', state: 'MERGED', draft: false, destination: 'PROJ-1_1', sourceCommit: null, host: 'Bitbucket' as const }
  const before = tip('PROJ-1_3')
  const updated = await updateFromDefault(runGit, f.repo, { kind: 'ok', byBranch: { 'PROJ-1_2': merged } })
  assert.equal(updated.kind === 'refused' && updated.reason, 'merged-into-parent')
  assert.match(updated.kind === 'refused' ? updated.detail : '', /PROJ-1_2 was merged into PROJ-1_1/)
  const restacked = await restack(runGit, f.repo)
  assert.equal(restacked.kind === 'refused' && restacked.reason, 'merged-into-parent')
  assert.equal(tip('PROJ-1_3'), before, 'nothing moved')
})

test('Keep: the parent takes the merge, the merged branch leaves the stack, then Restack and Push finish it', async () => {
  mergedIntoParent()
  const merged = tip('refs/remotes/origin/PROJ-1_1')
  assert.deepEqual(await keepMerge(runGit, f.repo, 'PROJ-1_2'), {
    ok: true,
    detail: 'PROJ-1_1 now has PROJ-1_2 in it, and PROJ-1_2 is gone. Restack to put the branches above on PROJ-1_1, then Push.'
  })
  assert.equal(tip('PROJ-1_1'), merged, 'fast-forwarded to the merge')
  assert.equal(f.git('branch', '--list', 'PROJ-1_2'), '', 'local branch deleted')
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_3', 'still where you were')

  const third = (await entries())['PROJ-1_3']
  assert.equal(third.parent, 'PROJ-1_1')
  assert.equal(third.behind, 1, 'behind the merge commit')
  assert.deepEqual(await restack(runGit, f.repo), { kind: 'done', moved: ['PROJ-1_3'] })
  assert.ok(isAncestor('PROJ-1_1', 'PROJ-1_3'))
  assert.deepEqual(await push(runGit, f.repo, undefined, { checkBase: true }), { pushed: ['PROJ-1_3'], failed: [] })
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), merged, "origin's merge kept")
})

test('Keep from the merged branch itself moves you to the parent; a source branch origin kept is deleted there too', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1', { deleteSource: false })
  const result = await keepMerge(runGit, f.repo, 'PROJ-1_2')
  assert.equal(result.ok, true)
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_1')
  assert.ok(!onOrigin('PROJ-1_2'))
  assert.equal(tip('PROJ-1_1'), tip('refs/remotes/origin/PROJ-1_1'))
})

test('Keep refuses when the parent has local commits origin lacks: fast-forwarding would drop them', async () => {
  mergedIntoParent()
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('unpushed-fix')
  const before = tip('PROJ-1_1')
  const result = await keepMerge(runGit, f.repo, 'PROJ-1_2')
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.message, /PROJ-1_1 has commits origin doesn't/)
  assert.equal(tip('PROJ-1_1'), before)
  assert.notEqual(f.git('branch', '--list', 'PROJ-1_2'), '', 'nothing deleted')
})

test('Undo: origin gets the parent as it was and the merged branch back, and the stack is whole again', async () => {
  mergedIntoParent()
  const first = tip('PROJ-1_1')
  assert.deepEqual(await undoMerge(runGit, f.repo, 'PROJ-1_2'), {
    ok: true,
    detail:
      "Origin's PROJ-1_1 is back to before the merge, and PROJ-1_2 is on origin again. That PR stays merged: open a new one for PROJ-1_2 into PROJ-1_1, and retarget the PRs above it."
  })
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), first)
  assert.equal(tip('refs/remotes/origin/PROJ-1_2'), tip('PROJ-1_2'))
  const after = await entries()
  assert.deepEqual(
    Object.values(after).map((e) => [e.branch, e.parent, e.mergedInto, e.needsPush, e.originOnly]),
    [
      ['PROJ-1_1', 'develop', null, false, []],
      ['PROJ-1_2', 'PROJ-1_1', null, false, []],
      ['PROJ-1_3', 'PROJ-1_2', null, false, []]
    ]
  )
})

test("Undo refuses when origin's parent also has commits the merged branch doesn't: it would drop them", async () => {
  mergedIntoParent()
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  const before = tip('refs/remotes/origin/PROJ-1_1')
  const result = await undoMerge(runGit, f.repo, 'PROJ-1_2')
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.message, /teammate-fix/)
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), before, 'origin untouched')
})

test('Keep and Undo refuse a branch that is not merged into its parent', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  for (const fix of [keepMerge, undoMerge]) {
    const result = await fix(runGit, f.repo, 'PROJ-1_2')
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.message, /PROJ-1_2 isn't merged into its parent/)
  }
})

test("Push holds when origin has a commit the local branch doesn't, and overwrites only when told to", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  f.git('checkout', '-q', 'PROJ-1_2')
  f.commit('my-change')
  const held = await push(runGit, f.repo, undefined, { checkBase: true })
  assert.deepEqual(held.pushed, [])
  assert.equal(held.held?.length, 1)
  assert.equal(held.held?.[0].branch, 'PROJ-1_1')
  assert.match(held.held?.[0].commits.join() ?? '', / teammate-fix$/)
  assert.equal(held.held?.[0].canTake, true, 'origin is only ahead: it can be taken as is')
  assert.notEqual(tip('refs/remotes/origin/PROJ-1_2'), tip('PROJ-1_2'), 'nothing pushed, the clean branch included')

  // PROJ-1_1 has nothing of its own to push: origin is only ahead of it. Overwrite still pushes it back.
  const overwritten = await push(runGit, f.repo, undefined, { overwrite: true })
  assert.deepEqual(overwritten, { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), tip('PROJ-1_1'))
})

test("Take origin's: a branch origin is only ahead of fast-forwards to it; Restack and Push carry it up the stack", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  assert.deepEqual(await takeOrigin(runGit, f.repo, 'PROJ-1_1'), {
    ok: true,
    detail: "PROJ-1_1 now matches origin. Restack to put the branches above on it, then Push."
  })
  assert.equal(tip('PROJ-1_1'), tip('refs/remotes/origin/PROJ-1_1'))
  assert.deepEqual(await restack(runGit, f.repo), { kind: 'done', moved: ['PROJ-1_2'] })
  assert.deepEqual(await push(runGit, f.repo, undefined, { checkBase: true }), { pushed: ['PROJ-1_2'], failed: [] })
})

test("Take origin's refuses a branch with local commits origin lacks, and Push's hold says it can't be taken", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  f.commit('my-fix')
  const before = tip('PROJ-1_1')
  const result = await takeOrigin(runGit, f.repo, 'PROJ-1_1')
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.message, /PROJ-1_1 has commits origin doesn't/)
  assert.equal(tip('PROJ-1_1'), before)
  const held = await push(runGit, f.repo)
  assert.equal(held.held?.[0].canTake, false)
})

/** APP-33 after its merge was pushed over: _2's PR merged into _1, but origin's _1 is back to before it. */
async function mergeUndone() {
  mergedIntoParent()
  assert.equal((await undoMerge(runGit, f.repo, 'PROJ-1_2')).ok, true)
}
const mergedPr = (destination: string) => ({
  kind: 'ok' as const,
  byBranch: {
    'PROJ-1_2': { id: 2, url: 'u', title: 't', state: 'MERGED' as const, draft: false, destination, sourceCommit: null, host: 'Bitbucket' as const },
    'PROJ-1_3': { id: 3, url: 'u', title: 't', state: 'OPEN' as const, draft: false, destination: 'PROJ-1_1', sourceCommit: null, host: 'Bitbucket' as const }
  }
})

test('Fold: a PR merged into its parent that the parent lost goes back in; the branch above sits on the parent', async () => {
  await mergeUndone()
  const second = tip('PROJ-1_2')
  assert.deepEqual(await foldMerge(runGit, f.repo, 'PROJ-1_2', mergedPr('PROJ-1_1')), {
    ok: true,
    detail: 'PROJ-1_1 has PROJ-1_2 in it again, and PROJ-1_2 is gone. The branches above sit on PROJ-1_1.'
  })
  assert.equal(tip('PROJ-1_1'), second, 'fast-forwarded: no merge commit')
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), second, 'pushed')
  assert.equal(f.git('branch', '--list', 'PROJ-1_2'), '')
  assert.ok(!onOrigin('PROJ-1_2'))
  const third = (await entries())['PROJ-1_3']
  assert.deepEqual([third.parent, third.behind, third.needsPush], ['PROJ-1_1', 0, false], 'nothing left to restack or push')
})

test('Fold refuses without a PR merged into the parent, or with the parent moved past the branch', async () => {
  await mergeUndone()
  const noPr = await foldMerge(runGit, f.repo, 'PROJ-1_2', { kind: 'ok', byBranch: {} })
  assert.match(noPr.ok ? '' : noPr.message, /PROJ-1_2's PR wasn't merged into PROJ-1_1/)
  const intoDevelop = await foldMerge(runGit, f.repo, 'PROJ-1_2', mergedPr('develop'))
  assert.equal(intoDevelop.ok, false)

  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  f.git('checkout', '-q', 'PROJ-1_1')
  f.git('merge', '-q', '--ff-only', 'refs/remotes/origin/PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_3')
  const before = tip('refs/remotes/origin/PROJ-1_1')
  const moved = await foldMerge(runGit, f.repo, 'PROJ-1_2', mergedPr('PROJ-1_1'))
  assert.match(moved.ok ? '' : moved.message, /PROJ-1_2 isn't on PROJ-1_1.*Restack/)
  assert.equal(tip('refs/remotes/origin/PROJ-1_1'), before, 'origin untouched')
})

test('Fold refuses when the local parent differs from origin: it would push something nobody saw', async () => {
  await mergeUndone()
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  const result = await foldMerge(runGit, f.repo, 'PROJ-1_2', mergedPr('PROJ-1_1'))
  assert.match(result.ok ? '' : result.message, /PROJ-1_1 differs from origin/)
})

test('Update says a PR merged into its parent can be folded back, not that it was squash-merged', async () => {
  await mergeUndone()
  const result = await updateFromDefault(runGit, f.repo, mergedPr('PROJ-1_1'))
  assert.equal(result.kind === 'refused' && result.reason, 'merged-into-parent')
  assert.match(result.kind === 'refused' ? result.detail : '', /PROJ-1_2's PR merged into PROJ-1_1, which doesn't have it.*Fold/)
})
