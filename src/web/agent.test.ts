import { assert, test } from 'orca/testing'
import { showcase } from '../testing/showcase'
import { createFollower, whyWait, type AgentDeps, type Agents } from './agent'
import type { Stack } from './loader'
import type { Step } from './result'

const stack = (showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack })['stack.get'](null)
const restacked: Stack = { ...stack, entries: stack.entries.map((entry) => ({ ...entry, behind: 0 })) }
const settled = () => new Promise((resolve) => setTimeout(resolve, 5))

/** Claude Code on APP-51_3, with git and Orca as the test says. `now` can change on the way. */
async function start(kept: Agents = {}, changes: Partial<AgentDeps> = {}) {
  const log: string[] = []
  const now = { stack, isClean: true, orca: 'working' as 'working' | 'waiting' | 'done' | undefined, isAlive: true }
  let stored = kept
  const follower = createFollower({
    recall: async () => stored,
    remember: (agents) => (stored = agents),
    readStack: async () => now.stack,
    isClean: async () => now.isClean,
    ask: async () => ({ alive: now.isAlive, state: now.orca }),
    showTerminal: async (id) => log.push(`show ${id}`),
    closeTerminal: async ({ terminalId, key }) => log.push(`close ${terminalId} ${key}`),
    giveUp: async ({ key }) => (log.push(`give up ${key}`), { message: null }),
    changed: () => log.push('changed'),
    show: () => {},
    ...changes
  })
  await settled()
  if (!Object.keys(kept).length) follower.follow('ws', stack, { terminalId: 't1', branches: ['APP-51_3'], workspaceId: 'ws' })
  const choose = (does: 'dismiss' | 'check-agent' | 'close-agent' | 'show-terminal' | 'give-up') => follower.choose(follower.on(stack)!, { does } as Step)
  return { follower, log, now, choose, state: () => follower.on(stack)?.state, title: () => follower.resultOn(stack)?.title, stored: () => stored }
}
const saved = (state: Agents[string]['state']): Agents => ({ ws: { terminalId: 't1', branches: ['APP-51_3'], workspaceId: 'ws', state, repo: stack.repo } })

test('its state is kept where a reopened panel finds it, and holds the buttons', async () => {
  const { follower, stored, title } = await start()
  assert.equal(title(), 'Claude Code is on the conflict')
  assert.equal(whyWait(follower.on(stack)), 'Claude Code is resolving a conflict.')
  assert.deepEqual(stored(), saved('working'))
  assert.equal(follower.on({ key: 'APP-51', repo: 'another' }), null)
})

test('when Orca says it is done, git says whether the stack is', async () => {
  const { follower, now, log, state } = await start()
  follower.onStatus({ terminalId: 't1', state: 'done' })
  await settled()
  assert.equal(state(), 'stopped')
  now.stack = restacked
  follower.onStatus({ terminalId: 't1', state: 'done' })
  await settled()
  assert.equal(state(), 'finished')
  assert.equal(whyWait(follower.on(stack)), null)
  assert.deepEqual(log, ['changed', 'changed'])
})

test('news that it is done overtakes a check from before that', async () => {
  let answer = (_: Stack) => {}
  const reads = [new Promise<Stack>((resolve) => (answer = resolve)), Promise.resolve(restacked)]
  const { follower, state } = await start({}, { readStack: () => reads.shift()! })
  const before = follower.look(stack)
  await settled()
  follower.onStatus({ terminalId: 't1', state: 'done' })
  await settled()
  assert.equal(state(), 'finished')
  answer(stack)
  await before
  assert.equal(state(), 'finished')
})

test("another agent's news is not about it", async () => {
  const { follower, state } = await start()
  follower.onStatus({ terminalId: 't2', state: 'waiting' })
  follower.onStatus({ state: 'waiting' })
  assert.equal(state(), 'working')
  follower.onStatus({ terminalId: 't1', state: 'blocked' })
  assert.equal(state(), 'waiting')
})

test('while it works, its stack looks restacked only once nothing is left half done', async () => {
  const { follower, now, state } = await start()
  Object.assign(now, { stack: restacked, isClean: false })
  await follower.look(stack)
  assert.equal(state(), 'working')
  now.isClean = true
  await follower.look(stack)
  assert.equal(state(), 'restacked')
})

test('a check you ask for says what is missing', async () => {
  const { follower, now, choose } = await start()
  await choose('check-agent')
  assert.equal(follower.resultOn(stack)?.lines[1], 'Not there yet: APP-51_3.')
  Object.assign(now, { stack: restacked, isClean: false })
  await choose('check-agent')
  assert.equal(follower.resultOn(stack)?.lines[1], 'Its changes are not all committed yet.')
})

test('a panel opened again finds out what happened meanwhile', async () => {
  const cases = [
    ['working', { orca: 'waiting' }, 'waiting'],
    ['working', { orca: 'done', stack: restacked }, 'finished'],
    ['working', { isAlive: false }, 'stopped'],
    ['working', { isAlive: false, stack: restacked }, 'closed'],
    ['waiting', { orca: undefined }, 'waiting'],
    ['stopped', { orca: undefined, stack: restacked }, 'finished'],
    ['finished', { orca: 'done' }, 'finished'],
    ['finished', { isAlive: false }, undefined]
  ] as const
  for (const [before, seen, after] of cases) {
    const { follower, now, state } = await start(saved(before))
    Object.assign(now, seen)
    await follower.look(stack)
    assert.equal(state(), after, `${before}, then ${JSON.stringify(Object.keys(seen))}`)
  }
})

test('with its terminal closed halfway there is none to go to', async () => {
  const { follower, now, choose } = await start()
  now.isAlive = false
  await follower.look(stack)
  assert.deepEqual(follower.resultOn(stack)?.choices.map(({ does }) => does), ['check-agent'])
  now.stack = restacked
  await choose('check-agent')
  assert.equal(follower.resultOn(stack)?.title, "Claude Code's terminal is closed")
})

test('put away at work it stays quiet until there is news; after that it is forgotten', async () => {
  const { follower, choose, title, state } = await start()
  await choose('dismiss')
  assert.deepEqual([title(), state()], [undefined, 'working'])
  follower.onStatus({ terminalId: 't1', state: 'waiting' })
  assert.equal(title(), 'Claude Code needs you')
  follower.onStatus({ terminalId: 't1', state: 'done' })
  await settled()
  await choose('dismiss')
  assert.equal(state(), undefined)
})

test('closing its session ends it', async () => {
  const { choose, log, state, stored } = await start(saved('finished'))
  await choose('show-terminal')
  await choose('close-agent')
  assert.deepEqual([log, state(), stored()], [['show t1', 'close t1 APP-51'], undefined, {}])
})

test("when git or Orca can't be reached, it stays as it was", async () => {
  const { follower, state } = await start({}, { readStack: () => Promise.reject(new Error('no git')) })
  await follower.look(stack)
  assert.equal(state(), 'working')
})

test('stopped halfway in a folder of its own, with its terminal closed: what it left can be undone', async () => {
  const left = { ws: { ...saved('working').ws, folder: '/repo/.claude/worktrees/stacked-prs/claude-APP-51' } }
  const { follower, now, log, choose, state } = await start(left)
  now.isAlive = false
  await follower.look(stack)
  assert.equal(state(), 'stopped')
  assert.deepEqual(follower.resultOn(stack)?.choices.map(({ does }) => does), ['give-up', 'check-agent'])
  await choose('give-up')
  assert.ok(log.includes('give up APP-51'))
  assert.equal(state(), undefined)
})

test('pressing a button it holds says again what was put away', async () => {
  const { follower, choose, title } = await start()
  await choose('dismiss')
  assert.equal(title(), undefined)
  follower.tell(follower.on(stack)!)
  assert.equal(title(), 'Claude Code is on the conflict')
})
