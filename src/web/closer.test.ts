import { assert, test } from 'orca/testing'
import type { BranchPlan, WorkspacePlan } from '../closeout'
import type { CloseOutCheck } from '../protocol'
import { closingPace, createCloser, type CloserDeps, type Closing, type Plan } from './closer'

closingPace.leastMs = 0
/** Until nothing is checked or run any more, however slow the machine. */
async function settled({ now }: Pick<ReturnType<typeof createCloser>, 'now'>): Promise<void> {
  const isBusy = () => {
    const { since, run } = now() ?? { since: null }
    return since !== null || run?.status === 'running' || Object.values(run?.copies ?? {}).includes('running')
  }
  do await new Promise((resolve) => setTimeout(resolve, 5))
  while (isBusy())
}
const stack = { key: 'APP-38', repo: 'dashboard' }
const MERGED = { action: 'delete', tip: '1f3a9c2' } as const
const pr = { id: 71, state: 'MERGED', host: 'github' } as unknown as BranchPlan['pr']
const branch = (name: string, changes: Partial<BranchPlan> = {}): BranchPlan => ({ repo: 'dashboard', branch: name, pr, local: MERGED, origin: { action: 'gone' }, ...changes })

/** One workspace on the top branch, and two merged branches. */
const plan = (changes: Partial<Plan> = {}): Plan => ({
  kind: 'plan',
  key: 'APP-38',
  workspaces: [{ id: 'w', path: '/work/APP-38', folder: '/work/APP-38', branch: 'APP-38_2', repo: 'dashboard', main: false, dirty: false, action: 'complete' } as WorkspacePlan],
  releases: [{ repo: 'dashboard', branch: 'APP-38_2', path: '/work/APP-38', main: false, action: 'release', to: 'origin/develop' }],
  branches: [branch('APP-38_1'), branch('APP-38_2')],
  ...changes
})
const checked = (view: CloseOutCheck['view'] = plan()): CloseOutCheck => ({ view, steps: [], cli: true })

function start(changes: Partial<CloserDeps> = {}) {
  const calls: string[] = []
  /** How many rows were running each time something was shown. */
  const running: number[] = []
  const kept: { now: Closing | null } = { now: null }
  const answers = {
    check: async () => checked(),
    complete: async () => ({ ok: true }) as const,
    release: async () => ({ ok: true }) as const,
    remove: async ({ branch }) => ({ ok: true, restore: `git branch ${branch} 1f3a9c2` }) as const,
    ...changes
  } as CloserDeps
  const closer = createCloser({
    check: (input) => (calls.push('check'), answers.check(input)),
    complete: (input) => (calls.push(`complete ${input.path}`), answers.complete(input)),
    release: (input) => (calls.push(`${input.how} ${input.path}`), answers.release(input)),
    remove: (copy) => (calls.push(`delete ${copy.branch} ${copy.side}${copy.optIn ? ' opted in' : ''}${copy.anyway ? ' anyway' : ''}`), answers.remove(copy)),
    hold: () => (calls.push('hold'), async () => void calls.push('let go')),
    forgetClaim: (key) => calls.push(`forget ${key}`),
    remember: (closing) => (kept.now = closing && JSON.parse(JSON.stringify(closing))),
    show() {
      const { run } = closer.now() ?? {}
      running.push([run?.workspaces, run?.releases, run?.copies].flatMap((rows) => Object.values(rows ?? {})).filter((row) => row === 'running').length)
    }
  })
  return { closer, calls, running, kept }
}

async function opened(changes: Partial<CloserDeps> = {}) {
  const started = start(changes)
  started.closer.open(stack)
  await settled(started.closer)
  started.calls.length = 0
  return started
}

test('checking says what it does now, and changes nothing', async () => {
  const { closer, calls } = start()
  closer.open(stack)
  closer.onProgress({ id: 'prs', label: 'Read PRs', state: 'running' })
  assert.equal(closer.now()?.doing, 'Read PRs')
  await settled(closer)
  assert.equal(closer.now()?.check?.view.kind, 'plan')
  assert.deepEqual(calls, ['check'])
})

test('it marks, frees and deletes one at a time, in that order', async () => {
  const { closer, calls, running } = await opened()
  closer.run()
  await settled(closer)
  assert.deepEqual(calls, ['hold', 'complete /work/APP-38', 'detach /work/APP-38', 'delete APP-38_1 local', 'delete APP-38_2 local', 'forget APP-38', 'let go'])
  assert.equal(closer.now()?.run?.status, 'done')
  assert.deepEqual(closer.now()?.run?.restores.map(({ command }) => command), ['git branch APP-38_1 1f3a9c2', 'git branch APP-38_2 1f3a9c2'])
  assert.equal(Math.max(...running), 1)
})

test('ticking Remove the workspaces removes them instead of moving them', async () => {
  const { closer, calls } = await opened()
  closer.setRemove(true)
  closer.run()
  await settled(closer)
  assert.ok(calls.includes('remove /work/APP-38'))
  assert.equal(closer.now()?.run?.removed.length, 1)
})

test('Forget says so with every request', async () => {
  const modes: unknown[] = []
  const note = ({ mode }: { mode?: string }) => void modes.push(mode)
  const { closer } = start({
    check: async (input) => (note(input), checked(plan({ workspaces: [], mode: 'forget' }))),
    release: async (input) => (note(input), { ok: true }),
    remove: async (input) => (note(input), { ok: true, restore: null })
  })
  closer.open({ ...stack, mode: 'forget' })
  await settled(closer)
  closer.run()
  await settled(closer)
  assert.deepEqual(modes, ['forget', 'forget', 'forget', 'forget'])
})

test('a declined branch goes only when ticked', async () => {
  const declined = checked(plan({ workspaces: [], releases: [], branches: [branch('APP-38_1', { local: { action: 'opt-in', tip: '8d07b4e' } })] }))
  const { closer, calls } = await opened({ check: async () => declined })
  closer.run()
  await settled(closer)
  assert.deepEqual(calls, ['hold', 'let go'])
  const again = await opened({ check: async () => declined })
  again.closer.tick('dashboard:APP-38_1', true)
  again.closer.run()
  await settled(again.closer)
  assert.ok(again.calls.includes('delete APP-38_1 local opted in'))
})

test('a failure stops it there, and carrying on checks again and skips what is done', async () => {
  let isBroken = true
  const { closer, calls } = await opened({ release: async () => (isBroken ? { ok: false, message: 'the folder is busy' } : { ok: true }) })
  closer.run()
  await settled(closer)
  assert.equal(closer.now()?.run?.status, 'stopped')
  assert.ok(!calls.some((call) => call.startsWith('delete')))
  const { result } = closer.now()!
  assert.match(result!.lines[0], /the folder is busy\. Everything before it is done\./)
  assert.deepEqual(result!.choices.map(({ does }) => does), ['carry-on'])

  isBroken = false
  calls.length = 0
  closer.choose({ does: 'carry-on' })
  await settled(closer)
  assert.deepEqual(calls.slice(0, 3), ['check', 'hold', 'detach /work/APP-38'])
  assert.equal(closer.now()?.run?.status, 'done')
})

test('what is done stays in its place when the next check no longer finds it', async () => {
  let checks = 0
  const { closer } = await opened({
    check: async () => checked(checks++ ? plan({ workspaces: [], releases: [], branches: [branch('APP-38_2')] }) : plan()),
    remove: async ({ branch }) => (branch === 'APP-38_2' && checks === 1 ? { ok: false, message: 'it moved' } : { ok: true, restore: '' })
  })
  closer.run()
  await settled(closer)
  closer.run()
  await settled(closer)
  const { workspaces, releases, branches } = closer.now()!.check!.view as Plan
  assert.deepEqual([workspaces.length, releases.length, branches.map(({ branch }) => branch)], [1, 1, ['APP-38_1', 'APP-38_2']])
  assert.equal(closer.now()?.run?.status, 'done')
})

test("once something is done, a check that fails doesn't take it off the screen", async () => {
  let checks = 0
  const { closer } = await opened({
    check: async () => {
      if (checks++) throw new Error('no network')
      return checked()
    },
    release: async () => ({ ok: false, message: 'the folder is busy' })
  })
  closer.run()
  await settled(closer)
  closer.run()
  await settled(closer)
  const { problem, check, result, run } = closer.now()!
  assert.deepEqual([problem, check?.view.kind, result?.lines, run?.status], [null, 'plan', ['no network'], 'stopped'])
})

test('a branch kept for its commits is deleted only after it was asked twice', async () => {
  const kept = checked(plan({ workspaces: [], releases: [], branches: [branch('APP-38_1', { local: { action: 'keep', reason: 'not-in-pr', commits: 2, tip: '8d07b4e' } })] }))
  const { closer, calls } = await opened({ check: async () => kept })
  closer.askAnyway('dashboard:APP-38_1')
  assert.equal(closer.now()?.result, null, 'not before the run')
  closer.run()
  await settled(closer)
  calls.length = 0
  closer.askAnyway('dashboard:APP-38_1')
  assert.match(closer.now()!.result!.lines[0], /^2 commits on APP-38_1/)
  assert.deepEqual(calls, [])
  closer.choose({ does: 'delete-anyway', branch: 'dashboard:APP-38_1' })
  await settled(closer)
  assert.deepEqual(calls, ['delete APP-38_1 local anyway', 'forget APP-38'])
})

test('a panel closed on a run comes back with what was done and how to undo it, and carries on', async () => {
  const first = await opened()
  first.closer.run()
  while (first.kept.now?.run?.copies['dashboard:APP-38_2:local'] !== 'running') await new Promise((resolve) => setTimeout(resolve))
  const { closer, calls } = start()
  closer.resume(first.kept.now)
  const { run, result } = closer.now()!
  assert.deepEqual([run?.status, run?.restores.length, result?.choices[0].does], ['stopped', 2, 'carry-on'], 'with the command for the delete it was on, which may have gone through')
  assert.deepEqual(run?.copies, { 'dashboard:APP-38_1:local': 'done' }, 'nothing is shown as running any more')
  closer.run()
  await settled(closer)
  assert.deepEqual(calls.filter((call) => call.startsWith('delete')), ['delete APP-38_2 local'])
  assert.equal(closer.now()?.run?.restores.length, 2)
})

test('a run that was left is not brought back', async () => {
  const { closer, kept } = await opened()
  closer.run()
  await settled(closer)
  assert.equal(kept.now?.run?.status, 'done')
  closer.leave()
  assert.equal(kept.now, null)
})

test('leaving drops a check, and never a run', async () => {
  const { closer } = start()
  closer.open(stack)
  closer.leave()
  await settled(closer)
  assert.equal(closer.now(), null)

  const { closer: running } = await opened()
  running.run()
  running.leave()
  running.open({ key: 'APP-42', repo: 'catalog' })
  assert.equal(running.now()?.key, 'APP-38')
  await settled(running)
  assert.equal(running.now()?.run?.status, 'done')
})
