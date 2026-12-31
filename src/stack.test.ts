// Stack discovery against real git repos (see testing/fixture.ts). No network.
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { discoverStack, resolveBase, runGit } from './stack'
import { changeOnOrigin, makeFixture, makeStack, mergeOnOrigin, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const discover = () => discoverStack(runGit, f.repo)
const entry = async (branch: string) => {
  const result = await discover()
  assert.equal(result.kind, 'stack')
  if (result.kind !== 'stack') throw new Error('not a stack')
  const found = result.entries.find((e) => e.branch === branch)
  assert.ok(found, `no entry for ${branch}`)
  return found!
}

test('a three-branch stack: positions, parents and the default branch', async () => {
  f = makeFixture('develop')
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'PROJ-1_2')
  const result = await discover()
  assert.equal(result.kind, 'stack')
  if (result.kind !== 'stack') return
  assert.equal(result.key, 'PROJ-1')
  assert.equal(result.current, 'PROJ-1_2')
  assert.equal(result.defaultBranch, 'develop')
  assert.deepEqual(
    result.entries.map((e) => [e.branch, e.position, e.parent, e.parentReason]),
    [
      ['PROJ-1_1', 1, 'develop', 'default'],
      ['PROJ-1_2', 2, 'PROJ-1_1', 'previous'],
      ['PROJ-1_3', 3, 'PROJ-1_2', 'previous']
    ]
  )
})

test('given a key, reads that stack wherever HEAD is; current is the stack branch checked out, else null', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  makeStack(f, 'PROJ-2', 1)
  f.git('checkout', '-q', 'PROJ-1_2')
  const onHead = await discover()
  const byKey = async () => {
    const result = await discoverStack(runGit, f.repo, 'PROJ-1')
    if (result.kind !== 'stack') throw new Error('not a stack')
    return result
  }
  assert.deepEqual(await byKey(), onHead, 'on the stack: the same as reading HEAD')

  f.git('checkout', '-q', 'develop')
  assert.deepEqual(await byKey(), { ...onHead, current: null }, 'on develop')
  f.git('checkout', '-q', 'PROJ-2_1')
  assert.equal((await byKey()).current, null, 'on another stack')
  f.git('checkout', '-q', '--detach')
  assert.equal((await byKey()).current, null, 'detached')
})

test('each branch has its latest commit, and the one it sits on', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const short = (ref: string) => f.git('rev-parse', '--short=7', ref)
  const first = await entry('PROJ-1_1')
  assert.equal(first.commit, `${short('PROJ-1_1')} ${f.git('log', '-1', '--format=%s', 'PROJ-1_1')}`)
  assert.equal(first.sitsOn, short('refs/remotes/origin/develop'))
  assert.equal((await entry('PROJ-1_2')).sitsOn, short('PROJ-1_1'))
})

test('it still sits on the same commit when its parent moves ahead or is rewritten', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const before = f.git('rev-parse', '--short=7', 'PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  assert.equal((await entry('PROJ-1_2')).sitsOn, before, 'the parent moved ahead')
  f.git('reset', '-q', '--hard', 'HEAD~1')
  writeFileSync(join(f.repo, 'more.txt'), 'more')
  f.git('add', '-A')
  f.git('commit', '-q', '--amend', '--no-edit')
  assert.notEqual(f.git('rev-parse', '--short=7', 'PROJ-1_1'), before)
  assert.equal((await entry('PROJ-1_2')).sitsOn, before, 'the parent was amended')
})

test('ahead and behind are counted against the parent', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  const second = await entry('PROJ-1_2')
  assert.equal(second.ahead, 1)
  assert.equal(second.behind, 1)
  const first = await entry('PROJ-1_1')
  assert.equal(first.ahead, 2)
  assert.equal(first.behind, 0)
})

test('detects main or master when origin has no develop', async () => {
  f = makeFixture('main')
  makeStack(f, 'PROJ-1', 1)
  const result = await discover()
  assert.equal(result.kind === 'stack' && result.defaultBranch, 'main')
})

/** Another branch on origin, at its default branch's tip. */
const alsoOnOrigin = (branch: string) => f.git('push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
const originHead = (branch: string) => f.git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`)

test("the base is origin's own default branch when it has no develop, main or master", async () => {
  f = makeFixture('trunk')
  assert.equal(await resolveBase(runGit, f.repo), null, 'origin/HEAD unset: nothing says trunk is it')
  originHead('trunk')
  assert.equal(await resolveBase(runGit, f.repo), 'trunk')
})

test('an origin/HEAD never outranks develop, main or master: a clone keeps the one it was made with', async () => {
  f = makeFixture('master')
  alsoOnOrigin('trunk')
  originHead('trunk')
  assert.equal(await resolveBase(runGit, f.repo), 'master')
  originHead('master')
  alsoOnOrigin('main')
  assert.equal(await resolveBase(runGit, f.repo), 'main', 'renamed from master, which origin kept')
  alsoOnOrigin('develop')
  assert.equal(await resolveBase(runGit, f.repo), 'develop', "a team on develop often leaves the host's default at master")
})

test("an origin/HEAD that names a branch origin no longer has, or a stack branch, isn't the base", async () => {
  f = makeFixture('main')
  originHead('gone')
  assert.equal(await resolveBase(runGit, f.repo), 'main')
  makeStack(f, 'PROJ-1', 1)
  originHead('PROJ-1_1')
  assert.equal(await resolveBase(runGit, f.repo), 'main')
})

test('stacked-prs.base in git config wins, from any worktree, and one origin lacks is no base rather than a guess', async () => {
  f = makeFixture()
  alsoOnOrigin('release/2')
  f.git('config', 'stacked-prs.base', 'release/2')
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', 'develop')
  assert.equal(await resolveBase(runGit, f.worktree('PROJ-1_1')), 'release/2')
  for (const wrong of ['relaese/2', 'origin/develop', 'release/*', 'HEAD', 'PROJ-1_1']) {
    f.git('config', 'stacked-prs.base', wrong)
    assert.equal(await resolveBase(runGit, f.repo), null, wrong)
  }
})

test('a branch with no _N suffix is standalone', async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'PROJ-9')
  f.commit('one')
  assert.deepEqual(await discover(), { kind: 'standalone', branch: 'PROJ-9' })
  f.git('checkout', '-q', '-b', 'PROJ-9_wip')
  assert.deepEqual(await discover(), { kind: 'standalone', branch: 'PROJ-9_wip' })
})

test('a merged and deleted parent falls through to the default branch', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  // PROJ-1_1 merges into develop with a merge commit, and its remote branch is deleted.
  f.git('checkout', '-q', 'develop')
  f.git('merge', '-q', '--no-ff', '-m', 'merge PROJ-1_1', 'PROJ-1_1')
  f.git('push', '-q', 'origin', 'develop', ':PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_2')
  const second = await entry('PROJ-1_2')
  assert.equal(second.parent, 'develop')
  assert.equal(second.parentReason, 'merged-previous')
})

test('a merged parent still on origin falls through too: GitHub keeps merged branches unless the repo deletes them', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  mergeOnOrigin(f, 'PROJ-1_1', 'develop', { deleteSource: false })
  const second = await entry('PROJ-1_2')
  assert.deepEqual([second.parent, second.parentReason], ['develop', 'merged-previous'])
})

test('a merged parent whose origin copy got new commits after the merge is still the parent', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  mergeOnOrigin(f, 'PROJ-1_1', 'develop', { deleteSource: false })
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('after-the-merge'))
  const second = await entry('PROJ-1_2')
  assert.deepEqual([second.parent, second.parentReason], ['PROJ-1_1', 'previous'])
})

test('a gap in the numbers is skipped when the branch is built on the next one below', async () => {
  // PROJ-1_2 lives in another repo for the same ticket; _3 here was made on _1.
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('PROJ-1-3')
  f.git('push', '-q', '-u', 'origin', 'PROJ-1_3')
  const third = await entry('PROJ-1_3')
  assert.equal(third.parent, 'PROJ-1_1')
  assert.equal(third.parentReason, 'skipped')
  assert.deepEqual(third.skipped, ['PROJ-1_2'])
  assert.equal(third.ahead, 1)
  assert.equal(third.behind, 0)
})

test('across a gap, a branch below that merged and left origin falls through to the default branch', async () => {
  // _2 lives in another repo; _3 here was made on _1, then _1 merged into develop and left origin.
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('PROJ-1-3')
  f.git('push', '-q', '-u', 'origin', 'PROJ-1_3')
  f.git('checkout', '-q', 'develop')
  f.git('merge', '-q', '--no-ff', '-m', 'merge PROJ-1_1', 'PROJ-1_1')
  f.git('push', '-q', 'origin', 'develop', ':PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_3')
  const third = await entry('PROJ-1_3')
  assert.equal(third.parent, 'develop')
  assert.equal(third.parentReason, 'merged-previous')
  assert.deepEqual(third.skipped, ['PROJ-1_2'])
  assert.equal(third.ahead, 1)
})

test('across a gap, a merged branch below that is still on origin falls through as well', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('PROJ-1-3')
  f.git('push', '-q', '-u', 'origin', 'PROJ-1_3')
  mergeOnOrigin(f, 'PROJ-1_1', 'develop', { deleteSource: false })
  const third = await entry('PROJ-1_3')
  assert.deepEqual([third.parent, third.parentReason, third.skipped], ['develop', 'merged-previous', ['PROJ-1_2']])
})

test('a parent that is gone, with the branch not built on the one below, is reported missing, not guessed', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  // _3 starts from develop, not _1: nothing ties it to the branch below.
  f.git('checkout', '-q', '-b', 'PROJ-1_3', 'develop')
  f.commit('PROJ-1-3')
  const third = await entry('PROJ-1_3')
  assert.equal(third.parent, null)
  assert.equal(third.parentReason, 'missing')
  assert.equal(third.ahead, null)
  assert.equal(third.behind, null)
})

test('a stack that starts above _1 in this repo targets the default branch from its lowest branch', async () => {
  // Numbering carries on from another repo's stack for the same ticket: _1 to _3 live elsewhere.
  f = makeFixture()
  for (const n of [4, 5]) {
    f.git('checkout', '-q', '-b', `PROJ-1_${n}`)
    f.commit(`PROJ-1-${n}`)
    f.git('push', '-q', '-u', 'origin', `PROJ-1_${n}`)
  }
  const bottom = await entry('PROJ-1_4')
  assert.equal(bottom.parent, 'develop')
  assert.equal(bottom.parentReason, 'default')
  assert.equal(bottom.ahead, 1)
  assert.equal(bottom.behind, 0)
  const next = await entry('PROJ-1_5')
  assert.equal(next.parent, 'PROJ-1_4')
  assert.equal(next.parentReason, 'previous')
})

test('an unpushed branch is still part of the stack', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_2')
  f.commit('local-only')
  const second = await entry('PROJ-1_2')
  assert.equal(second.local, true)
  assert.equal(second.onOrigin, false)
  assert.equal(second.parent, 'PROJ-1_1')
})

test('a stack branch checked out in another worktree is flagged with its path', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const elsewhere = f.worktree('PROJ-1_1')
  assert.equal((await entry('PROJ-1_1')).worktree, elsewhere)
  assert.equal((await entry('PROJ-1_2')).worktree, null)
})

test('a detached HEAD is reported, not treated as a branch', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '--detach')
  assert.deepEqual(await discover(), { kind: 'none', reason: 'detached' })
})

test('marks branches whose local tip differs from origin, or that origin lacks', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  assert.equal((await entry('PROJ-1_1')).needsPush, false)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('local-fix')
  assert.equal((await entry('PROJ-1_1')).needsPush, true)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  assert.equal((await entry('PROJ-1_3')).needsPush, true)
})

test('merged means a merge commit on develop brought the branch in; an empty new branch is not merged', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', 'develop')
  f.git('merge', '-q', '--no-ff', '-m', 'Merge PROJ-1_1', 'PROJ-1_1')
  f.git('push', '-q', 'origin', 'develop')
  f.git('checkout', '-q', '-b', 'PROJ-1_2', 'PROJ-1_1')
  // _2 has no commits of its own yet: everything in it is already in develop.
  const first = await entry('PROJ-1_1')
  const second = await entry('PROJ-1_2')
  assert.equal(first.merged, true)
  assert.equal(second.inDefault, true)
  assert.equal(second.merged, false)
})


// Rebase-merged, or picked onto develop by hand: each commit lands under a new id, with no merge commit.
// Develop moves first, so the copy can't come out as the very same commit.
const pickOntoDevelop = (...branches: string[]) =>
  changeOnOrigin(f, 'develop', () => {
    f.commit('teammate-change')
    for (const branch of branches) f.git('cherry-pick', `refs/heads/${branch}`)
  })

test('a branch whose commits landed on develop under other ids is merged and in develop, with nothing to push', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  pickOntoDevelop('PROJ-1_1')
  f.git('push', '-q', 'origin', ':PROJ-1_1')
  f.git('fetch', '-q', '--prune', 'origin')
  const first = await entry('PROJ-1_1')
  assert.equal(first.inDefault, true)
  assert.equal(first.merged, true)
  assert.equal(first.needsPush, false)
})

test('a branch with only some of its commits on develop under other ids is not merged', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  pickOntoDevelop('PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('not-landed')
  const first = await entry('PROJ-1_1')
  assert.equal(first.inDefault, false)
  assert.equal(first.merged, false)
})

test('across a gap, a branch below whose commits landed on develop under other ids falls through to develop', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('PROJ-1-3')
  f.git('push', '-q', '-u', 'origin', 'PROJ-1_3')
  pickOntoDevelop('PROJ-1_1')
  f.git('push', '-q', 'origin', ':PROJ-1_1')
  f.git('fetch', '-q', '--prune', 'origin')
  const third = await entry('PROJ-1_3')
  assert.equal(third.parent, 'develop')
  assert.equal(third.parentReason, 'merged-previous')
  assert.equal(third.merged, false)
})

test('reports when origin was last fetched, from git itself; null before any fetch', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const never = await discover()
  assert.equal(never.kind === 'stack' && never.fetchedAt, null)
  f.git('fetch', '-q', 'origin')
  const fetched = await discover()
  const at = fetched.kind === 'stack' ? fetched.fetchedAt : null
  assert.ok(at !== null && Math.abs(Date.now() - at) < 60_000, `fetchedAt ${at} is now`)
})

test("a branch merged into its parent on origin is flagged; the parent lists what only origin's copy has", async () => {
  // PROJ-1_2's PR was merged into PROJ-1_1 instead of waiting for it; Bitbucket deleted PROJ-1_2.
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1')
  const second = await entry('PROJ-1_2')
  assert.equal(second.mergedInto, 'PROJ-1_1')
  assert.equal(second.onOrigin, false)
  const first = await entry('PROJ-1_1')
  assert.equal(first.mergedInto, null)
  assert.equal(first.originOnly.length, 1)
  assert.match(first.originOnly[0], /^[0-9a-f]{7} PROJ-1-2$/)
  assert.equal((await entry('PROJ-1_3')).mergedInto, null, 'only the merged branch')
})

test('a branch merged into its parent is flagged whether or not origin kept its branch', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1', { deleteSource: false })
  assert.equal((await entry('PROJ-1_2')).mergedInto, 'PROJ-1_1')
})

test('an ordinary stack has nothing merged into a parent and nothing only on origin', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  const result = await discover()
  assert.ok(result.kind === 'stack')
  if (result.kind !== 'stack') return
  assert.deepEqual(
    result.entries.map((e) => [e.mergedInto, e.originOnly]),
    [
      [null, []],
      [null, []],
      [null, []]
    ]
  )
})

test("a rebased copy of origin's commit isn't origin-only, even when resolving a conflict changed it; a teammate's commit is", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  // Amend keeps the author and message, as a rebase does, but the content differs.
  writeFileSync(join(f.repo, 'PROJ-1-1'), 'resolved differently')
  f.git('commit', '-q', '-a', '--amend', '--no-edit')
  assert.deepEqual((await entry('PROJ-1_1')).originOnly, [])

  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate-fix'))
  const only = (await entry('PROJ-1_1')).originOnly
  assert.equal(only.length, 1)
  assert.match(only[0], / teammate-fix$/)
})

test('a merge of develop into the branch on origin is not origin-only: everything it brings is in develop', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  changeOnOrigin(f, 'develop', () => f.commit('teammate-change'))
  changeOnOrigin(f, 'PROJ-1_1', () => f.git('merge', '-q', '--no-ff', '-m', 'Merged develop into PROJ-1_1', 'refs/remotes/origin/develop'))
  const first = await entry('PROJ-1_1')
  assert.equal(first.needsPush, true)
  assert.deepEqual(first.originOnly, [])
})

test("a worktree whose folder was deleted (git still lists it until pruned) doesn't stop the stack from being read", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  f.git('branch', 'side')
  rmSync(f.worktree('side'), { recursive: true, force: true })
  f.git('checkout', '-q', 'PROJ-1_2')
  const result = await discoverStack(runGit, f.repo)
  assert.equal(result.kind, 'stack')
  assert.deepEqual(result.kind === 'stack' && result.entries.map((e) => e.branch), ['PROJ-1_1', 'PROJ-1_2'])
})
