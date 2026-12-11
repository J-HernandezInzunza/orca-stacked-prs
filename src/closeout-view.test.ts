// How the close-out review reads.
import { assert, test } from 'orca/testing'
import type { PrInfo } from './pr-host'
import type { BranchPlan, CloseOutPlan, ReleasePlan, WorkspacePlan } from './closeout'
import {
  anyway,
  branchRow,
  closable,
  closeOutWait,
  closedOutCompletely,
  doneSummary,
  playback,
  releaseName,
  releaseRow,
  removes,
  stepCount,
  stepFolded,
  stepKeeps,
  stepResult,
  summary,
  upsertStep,
  willDelete,
  workspaceRow,
  type CloseOutRun,
  type RowView
} from './closeout-view'
import type { StackEntry } from './stack'

const entry = (branch: string) => ({ branch }) as StackEntry
const pr = (state: PrInfo['state']): PrInfo => ({ id: 1, url: 'u', title: 't', state, draft: false, destination: 'develop', sourceCommit: null, host: 'Bitbucket' })

test('Close out is offered once every branch here has a merged or declined PR, and only with PRs read', () => {
  const entries = [entry('APP-1_1'), entry('APP-1_2')]
  assert.equal(closable(entries, { kind: 'ok', byBranch: { 'APP-1_1': pr('MERGED'), 'APP-1_2': pr('DECLINED') } }), true)
  assert.equal(closable(entries, { kind: 'ok', byBranch: { 'APP-1_1': pr('MERGED'), 'APP-1_2': pr('OPEN') } }), false)
  assert.equal(closable(entries, { kind: 'ok', byBranch: { 'APP-1_1': pr('MERGED') } }), false, 'a branch with no PR')
  assert.equal(closable(entries, { kind: 'unavailable', reason: 'failed' }), false)
  assert.equal(closable(entries, null), false, 'PRs still loading')
  assert.equal(closable([], { kind: 'ok', byBranch: {} }), false)
})

const ws = (overrides: Partial<WorkspacePlan>): WorkspacePlan =>
  ({ id: 'w', path: '/w', folder: '/w', branch: 'APP-1_1', repo: 'back', main: false, dirty: false, action: 'complete', ...overrides }) as WorkspacePlan

const branch = (overrides: Partial<BranchPlan>): BranchPlan => ({
  repo: 'back',
  branch: 'APP-1_1',
  pr: { id: 1, state: 'MERGED', host: 'Bitbucket' },
  local: { action: 'delete', tip: 'a' },
  origin: { action: 'delete', tip: 'b' },
  ...overrides
})

test('the summary counts each step across repos, and says how many branches keep a copy', () => {
  const clean: Extract<CloseOutPlan, { kind: 'plan' }> = {
    kind: 'plan',
    key: 'APP-1',
    workspaces: [ws({})],
    releases: [],
    branches: [branch({}), branch({ repo: 'front', branch: 'APP-1_2', origin: { action: 'gone' } })]
  }
  assert.deepEqual(summary(clean), {
    text: 'Across 2 repos: 1 workspace to mark Completed, then 2 local and 1 origin branch to delete.',
    tone: 'neutral'
  })
  const kept = { ...clean, branches: [...clean.branches, branch({ branch: 'APP-1_3', local: { action: 'keep', reason: 'uncommitted' } })] }
  assert.deepEqual(summary(kept), {
    text: 'Across 2 repos: 1 workspace to mark Completed, then 2 local and 2 origin branches to delete. 1 branch keeps a copy; each says why.',
    tone: 'warning'
  })
  const released: ReleasePlan = { repo: 'back', branch: 'APP-1_1', path: '/w', main: false, action: 'release', to: 'origin/develop' }
  assert.match(summary({ ...clean, releases: [released] }).text, /1 workspace to mark Completed, 1 checkout to move off its branch, then/)
})

test('a declined copy is deleted only when ticked', () => {
  assert.equal(willDelete({ action: 'opt-in', tip: 'a' }, false), false)
  assert.equal(willDelete({ action: 'opt-in', tip: 'a' }, true), true)
  assert.equal(willDelete({ action: 'keep', reason: 'outside-orca' }, true), false)
})

test('a workspace row waits, runs, then is done or failed with why; a main folder is skipped; uncommitted changes are noted', () => {
  assert.deepEqual(workspaceRow(ws({})), { mark: 'waiting', detail: 'back', note: null, acts: true, finished: false })
  assert.equal(workspaceRow(ws({}), 'running').mark, 'running')
  assert.deepEqual(workspaceRow(ws({}), 'done'), { mark: 'done', detail: 'back', note: null, acts: true, finished: true })
  assert.deepEqual(workspaceRow(ws({}), { failed: 'No worktree matches' }), { mark: 'failed', detail: 'back', note: 'No worktree matches', acts: true, finished: false })
  assert.match(workspaceRow(ws({ dirty: true })).note ?? '', /uncommitted/)
  const main = workspaceRow(ws({ main: true, action: 'skip', reason: 'main-folder' } as Partial<WorkspacePlan>))
  assert.deepEqual([main.mark, main.detail, main.acts], ['skipped', 'back main folder: not marked Completed', false])
})

test('a checkout row says where it moves, or why it stays; the name is its folder, or the repo for the main folder', () => {
  const where = { repo: 'back', branch: 'APP-1_1', path: '/w/back-APP-1', main: false }
  const detach: ReleasePlan = { ...where, action: 'release', to: 'origin/develop' }
  assert.equal(releaseName(detach), 'back-APP-1')
  assert.equal(releaseName({ ...detach, main: true }), 'back main folder')
  assert.deepEqual(releaseRow(detach), { mark: 'waiting', detail: 'APP-1_1 → origin/develop', note: null, acts: true, finished: false })
  assert.equal(releaseRow(detach, 'done').mark, 'done')
  assert.deepEqual(releaseRow({ ...where, action: 'keep', reason: 'uncommitted' }), {
    mark: 'kept',
    detail: 'stays on APP-1_1',
    note: 'checked out with uncommitted changes; commit or stash them, then check again',
    acts: false,
    finished: true
  })
})

test('a branch row puts both copies on one line, with one mark: done once every copy that acts is', () => {
  const closed = branch({ origin: { action: 'gone' } })
  assert.deepEqual(branchRow(closed, {}, false), { mark: 'waiting', detail: 'local to delete · origin already closed', note: null, acts: true, finished: false })
  assert.equal(branchRow(closed, { local: 'running' }, false).detail, 'local deleting… · origin already closed')
  assert.deepEqual(branchRow(closed, { local: 'done' }, false), { mark: 'done', detail: 'local deleted · origin already closed', note: null, acts: true, finished: true })
  const both = branch({})
  assert.equal(branchRow(both, { local: 'done' }, false).mark, 'waiting', 'origin still to go')
  assert.equal(branchRow(both, { local: 'done', origin: 'running' }, false).mark, 'running')
  const failed = branchRow(both, { local: 'done', origin: { failed: 'PR #7 still targets it' } }, false)
  assert.deepEqual([failed.mark, failed.detail, failed.note], ['failed', 'local deleted · origin kept', 'PR #7 still targets it'])
})

test('a branch the plan keeps reads as kept, with why, from the start or once its other copy is deleted', () => {
  const kept = branchRow(branch({ local: { action: 'keep', reason: 'not-in-pr', tip: 'a' }, origin: { action: 'gone' } }), {}, false)
  assert.deepEqual([kept.mark, kept.acts, kept.note], ['kept', false, "has commits the PR didn't merge"])
  const half = branch({ local: { action: 'keep', reason: 'not-in-pr', tip: 'a' } })
  assert.equal(branchRow(half, {}, false).mark, 'waiting')
  assert.equal(branchRow(half, { origin: 'done' }, false).mark, 'kept')
  const declined = branch({ pr: { id: 2, state: 'DECLINED', host: 'Bitbucket' }, local: { action: 'opt-in', tip: 'a' }, origin: { action: 'gone' } })
  assert.deepEqual([branchRow(declined, {}, false).mark, branchRow(declined, {}, false).note], ['kept', "PR #2 declined: its work isn't merged anywhere"])
  assert.deepEqual([branchRow(declined, {}, true).mark, branchRow(declined, {}, true).detail], ['waiting', 'local to delete · origin already closed'], 'ticked')
  assert.equal(branchRow(branch({ origin: { action: 'gone' } }), { local: 'done' }, false).detail, 'local deleted · origin already closed')
  assert.equal(branchRow(branch({ local: { action: 'gone' }, origin: { action: 'gone' } }), { local: 'done' }, false).detail, 'local deleted · origin already closed', 'deleted before a retry re-checked it')
})

test("a declined branch's note uses its host's word", () => {
  const closed = branch({ pr: { id: 2, state: 'DECLINED', host: 'GitHub' }, local: { action: 'opt-in', tip: 'a' }, origin: { action: 'gone' } })
  assert.equal(branchRow(closed, {}, false).note, "PR #2 closed: its work isn't merged anywhere")
})

test('a copy kept for commits the PR did not merge says how many; its local copy can be deleted anyway once Close out has run', () => {
  const kept = (commits?: number) => branch({ local: { action: 'keep', reason: 'not-in-pr', commits, tip: 'a' }, origin: { action: 'gone' } })
  assert.equal(branchRow(kept(2), {}, false).note, "has 2 commits the PR didn't merge")
  assert.equal(branchRow(kept(1), {}, false).note, "has 1 commit the PR didn't merge")
  assert.equal(branchRow(kept(), {}, false).note, "has commits the PR didn't merge", 'git could not count them')

  const done: CloseOutRun = { status: 'done', workspaces: {}, releases: {}, copies: {}, folded: [], removed: [], restores: [] }
  assert.match(anyway(kept(2), done) ?? '', /^2 commits on APP-1_1 aren't in the default branch\. /)
  assert.equal(anyway(kept(2), null), null, 'not before Close out has run')
  assert.equal(anyway(kept(2), { ...done, status: 'running' }), null)
  assert.equal(anyway(kept(2), { ...done, copies: { 'back:APP-1_1:local': 'done' } }), null, 'already deleted')
  assert.equal(anyway(branch({ local: { action: 'keep', reason: 'uncommitted' } }), done), null, 'only for commits the PR did not merge')
  assert.equal(anyway(branch({ local: { action: 'gone' }, origin: { action: 'keep', reason: 'not-in-pr', commits: 1, tip: 'b' } }), done), null, 'never origin')
})

test("Forget's rows name only the local copy; one with commits origin lacks says how many and can be deleted anyway", () => {
  const forgot = (local: BranchPlan['local']) => branch({ pr: null, local, origin: { action: 'skip' } })
  assert.equal(branchRow(forgot({ action: 'delete', tip: 'a' }), {}, false).detail, 'local to delete')
  const kept = forgot({ action: 'keep', reason: 'not-on-origin', commits: 2, tip: 'a' })
  assert.equal(branchRow(kept, {}, false).detail, 'local kept')
  assert.equal(branchRow(kept, {}, false).note, "has 2 commits that aren't on origin")
  assert.equal(branchRow(forgot({ action: 'keep', reason: 'not-on-origin', tip: 'a' }), {}, false).note, "has commits that aren't on origin")
  const done: CloseOutRun = { status: 'done', workspaces: {}, releases: {}, copies: {}, folded: [], removed: [], restores: [] }
  assert.match(anyway(kept, done) ?? '', /^2 commits on APP-1_1 aren't on origin\. Deleting the local branch drops them/)
})

test("Forget's summary counts only checkouts and local branches, and says origin isn't touched", () => {
  const plan: Extract<CloseOutPlan, { kind: 'plan' }> = {
    kind: 'plan',
    mode: 'forget',
    key: 'APP-1',
    workspaces: [],
    releases: [{ repo: 'back', branch: 'APP-1_1', path: '/w', main: false, action: 'release', to: 'origin/develop' }],
    branches: [branch({ pr: null, origin: { action: 'skip' } }), branch({ branch: 'APP-1_2', pr: null, origin: { action: 'skip' } })]
  }
  assert.deepEqual(summary(plan, {}, true), {
    text: "Across 1 repo: 1 workspace to remove, then 2 local branches to delete. Origin and its PRs aren't touched.",
    tone: 'neutral'
  })
})

test("a step counts the rows that act, and which of them have finished", () => {
  const rows = [workspaceRow(ws({}), 'done'), workspaceRow(ws({}), 'running'), workspaceRow(ws({ main: true, action: 'skip', reason: 'main-folder' } as Partial<WorkspacePlan>))]
  assert.deepEqual(stepCount(rows), { done: 1, total: 2 })
})

test('ticking a declined branch counts its copies as deletes in the summary', () => {
  const plan: Extract<CloseOutPlan, { kind: 'plan' }> = {
    kind: 'plan',
    key: 'APP-1',
    workspaces: [],
    releases: [],
    branches: [branch({ pr: { id: 2, state: 'DECLINED', host: 'Bitbucket' }, local: { action: 'opt-in', tip: 'a' }, origin: { action: 'opt-in', tip: 'b' } })]
  }
  assert.equal(summary(plan).text, 'Across 1 repo: nothing to do. 1 branch keeps a copy; each says why.')
  assert.deepEqual(summary(plan, { 'back:APP-1_1': true }), { text: 'Across 1 repo: 1 local and 1 origin branch to delete.', tone: 'neutral' })
})

test('a check step updates in place when it changes, and a new one goes last', () => {
  const a = { id: 'a', label: 'A', state: 'waiting' as const }
  const b = { id: 'b', label: 'B', state: 'waiting' as const }
  assert.deepEqual(upsertStep([], a), [a])
  assert.deepEqual(upsertStep([a, b], { ...a, state: 'done' }), [{ ...a, state: 'done' }, b])
  assert.deepEqual(upsertStep([a], b), [a, b])
})

const row = (mark: RowView['mark'], acts = true): RowView => ({ mark, detail: '', note: null, acts, finished: mark === 'done' || mark === 'kept' })

test('a step folds with no rows, or once the run folded it; a kept or failed row keeps it open; the person wins', () => {
  assert.equal(stepFolded([], false, undefined), true, 'nothing to do')
  assert.equal(stepFolded([row('done'), row('done')], false, undefined), false, 'finished, not yet folded by the run')
  assert.equal(stepFolded([row('done'), row('done')], true, undefined), true)
  assert.equal(stepFolded([row('done'), row('kept', false)], true, undefined), false, 'a kept row keeps its reason in view')
  assert.equal(stepFolded([row('failed')], true, undefined), false)
  assert.equal(stepFolded([row('done')], true, true), false, 'opened by the person')
  assert.equal(stepFolded([row('failed')], false, false), true, 'folded by the person')
})

test("a folded step's line says how many finished and were kept, or that it had nothing to do", () => {
  assert.equal(stepResult([row('done'), row('done')], 'deleted'), '2 deleted')
  assert.equal(stepResult([row('done'), row('kept', false)], 'moved'), '1 moved, 1 kept')
  assert.equal(stepResult([], 'done'), 'nothing to do')
})

const run = (overrides: Partial<CloseOutRun>): CloseOutRun => ({
  status: 'done',
  workspaces: {},
  releases: {},
  copies: {},
  folded: [],
  removed: [],
  restores: [],
  ...overrides
})

test('closed out completely only once the run is done and kept no branch', () => {
  const clean: Extract<CloseOutPlan, { kind: 'plan' }> = { kind: 'plan', key: 'APP-1', workspaces: [], releases: [], branches: [branch({})] }
  assert.equal(closedOutCompletely(clean, run({}), {}), true)
  assert.equal(closedOutCompletely(clean, run({ status: 'stopped' }), {}), false)
  assert.equal(closedOutCompletely(clean, null, {}), false)
  const kept = { ...clean, branches: [branch({ local: { action: 'keep', reason: 'uncommitted' } })] }
  assert.equal(closedOutCompletely(kept, run({}), {}), false)
  const declined = { ...clean, branches: [branch({ pr: { id: 2, state: 'DECLINED', host: 'Bitbucket' }, local: { action: 'opt-in', tip: 'a' }, origin: { action: 'gone' } })] }
  assert.equal(closedOutCompletely(declined, run({}), {}), false, 'not ticked: kept')
  assert.equal(closedOutCompletely(declined, run({}), { 'back:APP-1_1': true }), true, 'ticked: deleted')
})

test("the done sentence says what each step did, leaving out what's zero", () => {
  const plan: Extract<CloseOutPlan, { kind: 'plan' }> = {
    kind: 'plan',
    key: 'APP-1',
    workspaces: [],
    releases: [],
    branches: [branch({ origin: { action: 'gone' } }), branch({ branch: 'APP-1_2', origin: { action: 'gone' } })]
  }
  const copies = { 'back:APP-1_1:local': 'done' as const, 'back:APP-1_2:local': 'done' as const }
  assert.equal(doneSummary(plan, run({ copies }), {}), '2 local branches deleted.')
  const all = run({ copies, workspaces: { '/w': 'done' }, releases: { 'back:/w': 'done' } })
  assert.equal(doneSummary(plan, all, {}), '1 workspace marked Completed, 1 checkout moved off its branch, 2 local branches deleted.')
})

test('the checklist plays: settled steps as they ended, the next spinning, the rest waiting with no message yet', () => {
  const steps = [
    { id: 'a', label: 'A', state: 'done' as const },
    { id: 'b', label: 'B', state: 'failed' as const, message: 'no network' },
    { id: 'c', label: 'C', state: 'done' as const }
  ]
  assert.deepEqual(playback(steps, 0, true).map((s) => s.state), ['running', 'waiting', 'waiting'])
  assert.deepEqual(playback(steps, 1, false).map((s) => s.state), ['done', 'waiting', 'waiting'])
  assert.deepEqual(playback(steps, 1, true)[1], { id: 'b', label: 'B', state: 'running' }, 'its failure shows once it settles')
  assert.deepEqual(playback(steps, 3, false), steps)
})

test('a step keeps something when a checkout stays or a branch keeps a copy, matching what stays open', () => {
  const where = { repo: 'back', branch: 'APP-1_1', path: '/w', main: false }
  const plan: Extract<CloseOutPlan, { kind: 'plan' }> = {
    kind: 'plan',
    key: 'APP-1',
    workspaces: [ws({})],
    releases: [{ ...where, action: 'keep', reason: 'uncommitted' }],
    branches: [branch({ local: { action: 'keep', reason: 'uncommitted' } })]
  }
  assert.deepEqual([1, 2, 3].map((n) => stepKeeps(plan, n as 1 | 2 | 3, {})), [false, true, true])
  const keptRows = [releaseRow(plan.releases[0]), branchRow(plan.branches[0], { origin: 'done' }, false)]
  assert.deepEqual(keptRows.map((r) => stepFolded([r], true, undefined)), [false, false], 'and the view keeps those steps open')
  const clean = { ...plan, releases: [{ ...where, action: 'release' as const, to: 'origin/develop' }], branches: [branch({})] }
  assert.deepEqual([1, 2, 3].map((n) => stepKeeps(clean, n as 1 | 2 | 3, {})), [false, false, false])
})

test('with removing ticked, a workspace that would move is removed instead; the main folder and a kept checkout are not', () => {
  const at = (path: string, main = false) => ({ repo: 'back', branch: 'APP-1_1', path, main })
  const workspace: ReleasePlan = { ...at('/w'), action: 'release', to: 'origin/develop' }
  const mainFolder: ReleasePlan = { ...at('/repo', true), action: 'release', to: 'develop' }
  const kept: ReleasePlan = { ...at('/k'), action: 'keep', reason: 'uncommitted' }
  assert.deepEqual([workspace, mainFolder, kept].map((r) => removes(r, true)), [true, false, false])
  assert.equal(removes(workspace, false), false, 'unticked: detached')
  assert.equal(releaseRow(workspace, undefined, true).detail, 'APP-1_1: removed after its archive script')
  assert.equal(releaseRow(mainFolder, undefined, true).detail, 'APP-1_1 → develop')
  assert.equal(releaseRow(workspace, undefined, false).detail, 'APP-1_1 → origin/develop')
})

test('the summary and the done sentence count removed workspaces apart from moved checkouts', () => {
  const plan: Extract<CloseOutPlan, { kind: 'plan' }> = {
    kind: 'plan',
    key: 'APP-1',
    workspaces: [ws({}), ws({ id: 'w2', path: '/w2' })],
    releases: [
      { repo: 'back', branch: 'APP-1_1', path: '/w', main: false, action: 'release', to: 'origin/develop' },
      { repo: 'back', branch: 'APP-1_2', path: '/w2', main: false, action: 'release', to: 'origin/develop' },
      { repo: 'back', branch: 'APP-1_3', path: '/repo', main: true, action: 'release', to: 'develop' }
    ],
    branches: [branch({ origin: { action: 'gone' } })]
  }
  assert.equal(
    summary(plan, {}, true).text,
    'Across 1 repo: 2 workspaces to mark Completed, 2 workspaces to remove, 1 checkout to move off its branch, then 1 local branch to delete.'
  )
  assert.equal(summary(plan, {}, false).text, 'Across 1 repo: 2 workspaces to mark Completed, 3 checkouts to move off their branches, then 1 local branch to delete.')
  // One removed, then the person unticked and retried: the other was detached.
  const releases = { 'back:/w': 'done' as const, 'back:/w2': 'done' as const, 'back:/repo': 'done' as const }
  const done = run({ releases, removed: ['back:/w'], copies: { 'back:APP-1_1:local': 'done' } })
  assert.equal(doneSummary(plan, done, {}), '1 workspace removed, 2 checkouts moved off their branches, 1 local branch deleted.')
})

test("on a stack in several repos, Close out waits for the other repos' PRs, and says which and why", () => {
  const counts = (repo: string, c: Partial<{ open: number; merged: number; declined: number; none: number }>) =>
    ({ repo, kind: 'ok' as const, open: 0, merged: 0, declined: 0, none: 0, ...c })
  assert.equal(closeOutWait('api', ['api'], undefined), null, 'one repo: nothing else to wait for')
  assert.equal(closeOutWait('api', ['api', 'web'], undefined), "Checking the other repos' PRs…")
  const status = (repos: ReturnType<typeof counts>[]) => ({ kind: 'ok' as const, open: 0, merged: 0, declined: 0, none: 0, repos })
  assert.equal(closeOutWait('api', ['api', 'web'], status([counts('api', { merged: 1 }), counts('web', { merged: 3, declined: 1 })])), null)
  assert.equal(
    closeOutWait('api', ['api', 'web'], status([counts('api', { merged: 1 }), counts('web', { open: 4, none: 1 })])),
    'Waits for web: 4 open PRs, 1 branch without a PR.'
  )
  assert.equal(
    closeOutWait('api', ['api', 'web'], status([counts('api', { merged: 1 }), counts('web', { open: 1, none: 2 })])),
    'Waits for web: 1 open PR, 2 branches without PRs.'
  )
  const unread = { kind: 'unavailable' as const, message: 'x', repos: [counts('api', { merged: 1 }), { repo: 'web', kind: 'unavailable' as const, message: 'x' }] }
  assert.equal(closeOutWait('api', ['api', 'web'], unread), "Waits for web: its PRs couldn't be read.")
  assert.equal(
    closeOutWait('api', ['api', 'web', 'ios'], status([counts('api', { merged: 1 }), counts('web', { open: 1 }), counts('ios', { none: 1 })])),
    'Waits for web: 1 open PR. Waits for ios: 1 branch without a PR.'
  )
})
