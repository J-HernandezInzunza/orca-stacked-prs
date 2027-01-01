import { assert, test } from 'orca/testing'
import type { PushResult, RestackResult } from '../restack'
import { showcase } from '../testing/showcase'
import type { Stack } from './loader'
import type { Step } from './result'
import { createRunner, pace, type RunnerDeps } from './runner'

const made = (showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack })['stack.get'](null)
/** Every branch on the one below, so a push isn't refused before the worker hears of it. */
const stack = { ...made, entries: made.entries.map((entry) => ({ ...entry, behind: 0 })) }
const clean: PushResult = { pushed: ['APP-51_3'], failed: [] }
const stacked: RestackResult = { kind: 'done', moved: ['APP-51_3'] }
const settled = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

/** A runner whose worker does as the test says, with a log of what it was asked and when reading stopped and went on. */
function start(changes: Partial<RunnerDeps> = {}) {
  Object.assign(pace, { leastMs: 0, briefMs: 20 })
  const log: string[] = []
  const runner = createRunner({
    restack: async () => (log.push('restack'), stacked),
    update: async () => (log.push('update'), stacked),
    push: async ({ anyway, overwrite }) => (log.push(`push${anyway ? ' anyway' : ''}${overwrite ? ' overwrite' : ''}`), clean),
    fix: async ({ branch, fix }) => (log.push(`${fix} ${branch}`), { ok: true, detail: '' }),
    retarget: async ({ branch }) => (log.push(`retarget ${branch}`), { ok: true, id: 1, destination: '' }),
    resolve: async ({ action }) => (log.push(`resolve ${action}`), stacked),
    giveUp: async () => (log.push('give up'), { message: null }),
    follow: (_, { key }, { terminalId }) => void log.push(`follow ${terminalId} on ${key}`),
    othersOn: async () => null,
    hold: () => (log.push('hold'), async () => void log.push('read')),
    show: () => {},
    ...changes
  })
  return { runner, log, now: () => runner.activityIn('ws') }
}

test('the stack is not read while an action runs, and is read before its result shows', async () => {
  const { runner, log, now } = start()
  const done = runner.start('ws', stack, { does: 'restack' })
  assert.equal(now().running, 'restack')
  await done
  assert.deepEqual(log, ['hold', 'restack', 'read'])
  assert.equal(now().running, null)
  assert.equal(now().result?.title, 'Restacked')
  assert.deepEqual(now().result?.choices.map((choice) => choice.does), ['push'])
})

test('a second action waits its turn: pressing it does nothing', async () => {
  const { runner, log } = start()
  await Promise.all([runner.start('ws', stack, { does: 'restack' }), runner.start('ws', stack, { does: 'push' })])
  assert.ok(!log.includes('push'))
})

test('its steps show on its own branches only', async () => {
  const { runner, now } = start()
  const done = runner.start('ws', stack, { does: 'restack' })
  runner.onProgress({ branch: 'APP-51_3', phase: 'rebasing' })
  runner.onProgress({ branch: 'APP-42_3', phase: 'rebasing' })
  assert.deepEqual(Object.keys(now().progress), ['APP-51_3'])
  await done
  assert.deepEqual(now().progress, {})
})

test('one that ends after a workspace switch keeps its result for when you are back', async () => {
  const { runner, now } = start()
  await Promise.all([runner.start('ws', stack, { does: 'restack' }), runner.start('other', { ...stack, key: 'APP-42' }, { does: 'push' })])
  assert.equal(now().result?.title, 'Restacked')
  assert.equal(runner.activityIn('other').result, null)
})

test('a push that went through says nothing', async () => {
  const { runner, now } = start()
  await runner.push('ws', stack)
  assert.equal(now().result, null)
})

test("a push to someone else's branches asks first", async () => {
  const { runner, log, now } = start({ othersOn: async () => ({ mine: 0, others: [{ name: 'Dana Reyes', commits: 2 }] }) })
  await runner.push('ws', stack)
  assert.equal(log.length, 0)
  assert.equal(now().result?.title, "Push to someone else's branches?")
  await runner.start('ws', stack, { does: 'push' })
  assert.ok(log.includes('push'))
})

test("commits only origin has are never overwritten without a choice that says so", async () => {
  const held = [{ branch: 'APP-51_3', commits: ['1f3a9c2 Fix rounding'], canTake: true }]
  const { runner, log, now } = start({ push: async (how) => (log.push(how.overwrite ? 'overwrite' : 'push'), how.overwrite ? clean : { pushed: [], failed: [], held }) })
  await runner.push('ws', stack)
  assert.deepEqual(log.filter((line) => line.includes('p')), ['push'])
  const [take, overwrite] = now().result!.choices
  assert.deepEqual([take.label, overwrite.label, overwrite.isRisky], ["Take origin's APP-51_3", 'Overwrite origin', true])
  await runner.start('ws', stack, overwrite as Step)
  assert.ok(log.includes('overwrite'))
})

test('a moved base offers Update first, then Push anyway', async () => {
  const staleBase = { branch: 'APP-51_1', defaultBranch: 'develop', behind: 1 }
  const { runner, now } = start({ push: async () => ({ pushed: [], failed: [], staleBase }) })
  await runner.push('ws', stack)
  assert.equal(now().result?.title, 'develop moved: nothing pushed')
  assert.deepEqual(now().result?.choices.map((choice) => choice.does), ['update', 'push-anyway'])
})

test('a conflict says nothing changed', async () => {
  const conflict: RestackResult = { kind: 'conflict', detail: '', redo: { branches: [], steps: [], current: '' }, claude: 'missing' }
  const { runner, now } = start({ restack: async () => conflict })
  await runner.start('ws', stack, { does: 'restack' })
  assert.equal(now().result?.tone, 'danger')
  assert.equal(now().result?.lines[0], 'The rebase was undone, so nothing changed.')
})

test('an action the worker never answers frees the buttons and says why', async () => {
  const { runner, now } = start({ push: async () => Promise.reject(new Error('timed out')) })
  await runner.push('ws', stack)
  assert.equal(now().running, null)
  assert.deepEqual([now().result?.title, now().result?.lines], ['Push failed', ['timed out']])
})

test('"nothing to do" goes away by itself', async () => {
  const { runner, now } = start({ restack: async () => ({ kind: 'done', moved: [] }) })
  await runner.start('ws', stack, { does: 'restack' })
  assert.equal(now().result?.title, 'Already stacked')
  await settled(40)
  assert.equal(now().result, null)
})

test('a repair runs like any action, says which one it is, and has words only when they help', async () => {
  const { runner, log, now } = start()
  const done = runner.start('ws', stack, { does: 'retarget', branch: 'APP-51_2' })
  assert.deepEqual([now().running, now().repair], ['repair', { does: 'retarget', branch: 'APP-51_2' }])
  await done
  assert.deepEqual([now().repair, now().result], [null, null], 'the branch itself says it went well')
  await runner.start('ws', stack, { does: 'undo-merge', branch: 'APP-51_2' })
  assert.equal(now().result?.title, 'Merge undone')
  assert.deepEqual(log.filter((line) => line.includes('APP')), ['retarget APP-51_2', 'undo-merge APP-51_2'])
})

test("a PR that can't be retargeted says why", async () => {
  const { runner, now } = start({ retarget: async () => ({ ok: false, message: 'Not allowed.' }) })
  await runner.start('ws', stack, { does: 'retarget', branch: 'APP-51_2' })
  assert.deepEqual([now().result?.tone, now().result?.lines], ['danger', ['Not allowed.']])
})

test('a conflict can be handed to Claude Code, and then has nothing left to say itself', async () => {
  const conflict: RestackResult = { kind: 'conflict', detail: '', redo: { branches: [], steps: [], current: '' }, claude: 'available' }
  const { runner, log, now } = start({
    update: async () => conflict,
    resolve: async ({ action }) => (log.push(`resolve ${action}`), { ...conflict, agent: { terminalId: 't1', branches: ['APP-51_3'], workspaceId: 'ws' } })
  })
  await runner.start('ws', stack, { does: 'update' })
  const [resolve] = now().result!.choices
  assert.equal(resolve.label, 'Resolve with Claude Code')
  await runner.start('ws', stack, resolve as Step)
  assert.deepEqual(log.slice(2), ['hold', 'resolve update', 'read', 'follow t1 on APP-51'])
  assert.equal(now().result, null)
})

test('a push that is known to be refused asks right away, and can still be made', async () => {
  const moved = { ...stack, entries: stack.entries.map((entry, i) => ({ ...entry, behind: i ? 0 : 1 })) }
  const { runner, log, now } = start()
  await runner.start('ws', moved, { does: 'push' })
  assert.equal(log.length, 0)
  assert.deepEqual(now().result?.choices.map(({ does }) => does), ['update', 'push-anyway'])
  await runner.start('ws', moved, { does: 'push-anyway' })
  assert.ok(log.includes('push anyway'))
})

test('after a Restack on a base that moved on, Update is what is offered', async () => {
  const { runner, now } = start()
  await runner.start('ws', { ...stack, entries: stack.entries.map((entry, i) => ({ ...entry, behind: i === 1 ? 0 : 1 })) }, { does: 'restack' })
  assert.deepEqual(now().result?.choices.map(({ does }) => does), ['update'])
})

test("Push on a branch that's off its parent offers what puts it back", async () => {
  const offers = async (...behind: number[]) => {
    const { runner, log, now } = start()
    await runner.start('ws', { ...stack, entries: stack.entries.map((entry, i) => ({ ...entry, behind: behind[i] })) }, { does: 'push' })
    assert.equal(log.length, 0)
    return now().result?.choices.map(({ does }) => does)
  }
  assert.deepEqual(await offers(0, 0, 1), ['restack'])
  assert.deepEqual(await offers(1, 0, 1), ['update'], 'which restacks too')
})

test('what Claude Code left halfway can be undone, and nothing is left to say', async () => {
  const left: RestackResult = { kind: 'refused', reason: 'left-halfway', detail: 'Claude Code left APP-51 halfway.' }
  const { runner, log, now } = start({ restack: async () => left })
  await runner.start('ws', stack, { does: 'restack' })
  assert.deepEqual(now().result?.choices.map(({ does }) => does), ['give-up'])
  await runner.start('ws', stack, { does: 'give-up' })
  assert.ok(log.includes('give up'))
  assert.equal(now().result, null)
})

test('a word about a blocked button goes by itself, and never replaces what is running', async () => {
  const { runner, now } = start()
  const word = { tone: 'neutral' as const, title: 'Nothing to restack', lines: [], choices: [], isBrief: true }
  runner.say('ws', stack, word)
  assert.equal(now().result, word)
  await settled(40)
  assert.equal(now().result, null)
  const done = runner.start('ws', stack, { does: 'restack' })
  runner.say('ws', stack, word)
  assert.equal(now().result, null)
  await done
})
