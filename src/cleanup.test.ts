// Deleting a branch's copies against real repos: only the tip that was checked goes.
import { afterEach, assert, test } from 'orca/testing'
import { deleteLocal, deleteOrigin } from './cleanup'
import { runGit } from './stack'
import { changeOnOrigin, makeFixture, makeStack, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const has = (ref: string) => {
  try {
    f.git('rev-parse', '--verify', '--quiet', ref)
    return true
  } catch {
    return false
  }
}
const onOrigin = (branch: string) => !!f.git('ls-remote', 'origin', `refs/heads/${branch}`)

test('deletes the local branch at the checked tip, and says how to put it back', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  const tip = f.git('rev-parse', 'PROJ-1_1')
  assert.deepEqual(await deleteLocal(runGit, f.repo, 'PROJ-1_1', tip), { ok: true, restore: `git branch PROJ-1_1 ${tip}` })
  assert.ok(!has('refs/heads/PROJ-1_1'))
  f.git('branch', 'PROJ-1_1', tip)
  assert.ok(has('refs/heads/PROJ-1_1'), 'the restore command works')
})

test('keeps a local branch that moved since the check, or is checked out; one already gone is fine', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const checked = f.git('rev-parse', 'PROJ-1_1')
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('later')
  f.git('checkout', '-q', 'develop')
  const moved = await deleteLocal(runGit, f.repo, 'PROJ-1_1', checked)
  assert.deepEqual(moved, { ok: false, message: 'PROJ-1_1 has new commits since the check, so it was kept.' })
  assert.ok(has('refs/heads/PROJ-1_1'))

  f.worktree('PROJ-1_2')
  const out = await deleteLocal(runGit, f.repo, 'PROJ-1_2', f.git('rev-parse', 'PROJ-1_2'))
  assert.equal(out.ok, false, 'git refuses a checked-out branch')
  assert.ok(has('refs/heads/PROJ-1_2'))

  assert.deepEqual(await deleteLocal(runGit, f.repo, 'PROJ-1_9', checked), { ok: true, restore: null })
})

test("deletes origin's copy at the checked tip, and the restore command pushes it back", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const tip = f.git('rev-parse', 'refs/remotes/origin/PROJ-1_1')
  const result = await deleteOrigin(runGit, f.repo, 'PROJ-1_1', tip)
  assert.deepEqual(result, { ok: true, restore: `git push origin ${tip}:refs/heads/PROJ-1_1` })
  assert.ok(!onOrigin('PROJ-1_1'))
  assert.ok(!has('refs/remotes/origin/PROJ-1_1'), 'the remote-tracking copy goes too')
  f.git('push', '-q', 'origin', `${tip}:refs/heads/PROJ-1_1`)
  assert.ok(onOrigin('PROJ-1_1'), 'the restore command works')
})

test('keeps origin\'s copy when someone pushed to it after the check', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const checked = f.git('rev-parse', 'refs/remotes/origin/PROJ-1_1')
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('teammate'))
  const result = await deleteOrigin(runGit, f.repo, 'PROJ-1_1', checked)
  assert.deepEqual(result, { ok: false, message: 'PROJ-1_1 changed on origin since the check, so it was kept.' })
  assert.ok(onOrigin('PROJ-1_1'))
})
