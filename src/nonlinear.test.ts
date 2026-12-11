// Stacks that aren't a straight line: a branch with commits the branches above it lack (a fix on a
// middle branch), or one left behind on an old copy of its parent. APP-33: a fix on _5, then Update,
// left _5 on the old _3 and rebuilt _6 and _7 without the fix.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { push, restack, updateFromDefault, type ProgressEvent } from './restack'
import { discoverStack, runGit, type StackEntry } from './stack'
import { changeOnOrigin, makeFixture, makeStack, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const tip = (ref: string) => f.git('rev-parse', ref)
const isAncestor = (a: string, b: string) => {
  try {
    f.git('merge-base', '--is-ancestor', a, b)
    return true
  } catch {
    return false
  }
}
/** Subjects on `ref` and not on origin's develop, oldest first. */
const subjects = (ref: string) => f.git('log', '--reverse', '--format=%s', ref, '^refs/remotes/origin/develop').split('\n')
async function entries(): Promise<Record<string, StackEntry>> {
  const result = await discoverStack(runGit, f.repo)
  if (result.kind !== 'stack') throw new Error(result.kind)
  return Object.fromEntries(result.entries.map((e) => [e.branch, e]))
}
/** Every branch in `branches` sits on the one before it. */
function assertChained(branches: string[]) {
  for (let i = 1; i < branches.length; i++) {
    assert.ok(isAncestor(branches[i - 1], branches[i]), `${branches[i]} sits on ${branches[i - 1]}`)
  }
}

/** PROJ-1_1..3, then a fix on the middle branch that _3 lacks; ends on _3. */
function fixInTheMiddle() {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'PROJ-1_2')
  f.commit('fix-on-2')
  f.git('checkout', '-q', 'PROJ-1_3')
}

test('Restack carries a fix on a middle branch up to the branches above it', async () => {
  fixInTheMiddle()
  const first = tip('PROJ-1_1')
  const events: ProgressEvent[] = []
  assert.deepEqual(await restack(runGit, f.repo, (e) => events.push(e)), { kind: 'done', moved: ['PROJ-1_3'] })
  assert.deepEqual(subjects('PROJ-1_3'), ['PROJ-1-1', 'PROJ-1-2', 'fix-on-2', 'PROJ-1-3'])
  assertChained(['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3'])
  assert.equal(tip('PROJ-1_1'), first)
  assert.deepEqual(
    events.map((e) => `${e.branch} ${e.phase}`),
    ['PROJ-1_3 rebasing', 'PROJ-1_3 rebased'],
    'only the branch that moves is reported, and it never stays rebasing'
  )
})

test('Update lands every branch on develop, the middle fix included; none is left behind', async () => {
  fixInTheMiddle()
  changeOnOrigin(f, 'develop', () => f.commit('teammate-change'))
  const events: ProgressEvent[] = []
  const result = await updateFromDefault(runGit, f.repo, null, (e) => events.push(e))
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3'], dropped: [] })
  assertChained(['refs/remotes/origin/develop', 'PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3'])
  assert.deepEqual(subjects('PROJ-1_3'), ['PROJ-1-1', 'PROJ-1-2', 'fix-on-2', 'PROJ-1-3'])
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_3')
  const rebasing = events.filter((e) => e.phase === 'rebasing').map((e) => e.branch)
  const rebased = events.filter((e) => e.phase === 'rebased').map((e) => e.branch)
  assert.deepEqual(rebasing, rebased, 'every branch that started rebasing finished')
})

test('APP-33 replay: a branch left on an old copy of its parent is still found on it, and Restack repairs the stack', async () => {
  // _1, then _3 and _4 across a gap (as _3, _5, _6 across _4 on APP-33), then a fix on _3.
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  for (const n of [3, 4]) {
    f.git('checkout', '-q', '-b', `PROJ-1_${n}`)
    f.commit(`PROJ-1-${n}`)
    f.git('push', '-q', '-u', 'origin', `PROJ-1_${n}`)
  }
  f.git('checkout', '-q', 'PROJ-1_3')
  f.commit('fix-on-3')
  // What the old Update did: one rebase from the top. _1 and _4 move; _3, with the fix, stays behind.
  changeOnOrigin(f, 'develop', () => f.commit('teammate-change'))
  f.git('checkout', '-q', 'PROJ-1_4')
  f.git('rebase', '-q', '--update-refs', 'refs/remotes/origin/develop')
  f.git('checkout', '-q', 'PROJ-1_3')
  assert.ok(!isAncestor('PROJ-1_1', 'PROJ-1_3'), 'set up: _3 is on the old _1')

  const before = await entries()
  assert.equal(before['PROJ-1_3'].parent, 'PROJ-1_1', 'found on _1 by its rewritten commits, not reported missing')
  assert.equal(before['PROJ-1_3'].parentReason, 'skipped')

  const result = await restack(runGit, f.repo)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_3', 'PROJ-1_4'] })
  assertChained(['refs/remotes/origin/develop', 'PROJ-1_1', 'PROJ-1_3', 'PROJ-1_4'])
  assert.deepEqual(subjects('PROJ-1_4'), ['PROJ-1-1', 'PROJ-1-3', 'fix-on-3', 'PROJ-1-4'], 'the fix is in, nothing twice')
  const after = await entries()
  assert.deepEqual(
    ['PROJ-1_3', 'PROJ-1_4'].map((b) => [b, after[b].behind]),
    [
      ['PROJ-1_3', 0],
      ['PROJ-1_4', 0]
    ]
  )
})

test('a conflict partway up the stack puts back the branches already moved, and hands over every step', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  // A fix on _1 that _2 takes cleanly and _3 clashes with.
  f.git('checkout', '-q', 'PROJ-1_1')
  writeFileSync(join(f.repo, 'PROJ-1-3'), 'from _1')
  f.git('add', 'PROJ-1-3')
  f.git('commit', '-q', '-m', 'clash-with-3')
  const before = { two: tip('PROJ-1_2'), three: tip('PROJ-1_3') }
  const result = await restack(runGit, f.repo)
  assert.equal(result.kind, 'conflict')
  if (result.kind !== 'conflict') return
  assert.deepEqual(result.redo, {
    branches: ['PROJ-1_2', 'PROJ-1_3'],
    steps: [
      { branch: 'PROJ-1_2', onto: 'PROJ-1_1', upstream: tip('PROJ-1_1~1') },
      { branch: 'PROJ-1_3', onto: 'PROJ-1_2', upstream: before.two }
    ],
    current: 'PROJ-1_1'
  })
  assert.equal(tip('PROJ-1_2'), before.two, '_2 put back')
  assert.equal(tip('PROJ-1_3'), before.three)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(f.git('branch', '--show-current'), 'PROJ-1_1')
})

test('Push sends nothing while a branch is off its parent: the stack needs a Restack first', async () => {
  fixInTheMiddle()
  const result = await push(runGit, f.repo)
  assert.deepEqual(result, { pushed: [], failed: [], notOnParent: ['PROJ-1_3'] })
  assert.notEqual(tip('refs/remotes/origin/PROJ-1_2'), tip('PROJ-1_2'), 'the fix is not pushed either')
})

test('Push sends nothing while a branch has no known parent', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  // _3 starts from develop: nothing ties it to _1.
  f.git('checkout', '-q', '-b', 'PROJ-1_3', 'develop')
  f.commit('PROJ-1-3')
  const result = await push(runGit, f.repo)
  assert.deepEqual(result, { pushed: [], failed: [], notOnParent: ['PROJ-1_3'] })
})
