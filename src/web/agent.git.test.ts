// Follows a hand-off through the real worker, on a throwaway git repo with a real conflict. Orca and Claude Code are
// stand-ins: the test does the rebase the worker asked Claude Code for.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { makeFixture, type Fixture } from '../testing/fixture'
import * as main from '../worker'
import { createFollower, type Agents, type OrcaState } from './agent'
import type { Stack } from './loader'
import { createRunner, pace } from './runner'

pace.leastMs = 0
const path = process.env.PATH
let f: Fixture
let stop: (() => Promise<unknown>) | null = null
afterEach(async () => {
  await stop?.()
  stop = null
  process.env.PATH = path
  f?.cleanup()
})

/** PROJ-1 with its lowest branch moved on, so that its second one changes the same line. The page has just handed it over. */
async function handOver() {
  f = makeFixture()
  const line = (text: string) => writeFileSync(join(f.repo, 'tax.txt'), `${text}\n`)
  const commit = (message: string) => f.git('add', '-A') + f.git('commit', '-q', '-m', message)
  line('10%')
  commit('Start')
  f.git('checkout', '-q', '-b', 'PROJ-1_1')
  line('11%')
  commit('One')
  f.git('checkout', '-q', '-b', 'PROJ-1_2')
  line('12%')
  commit('Two')
  f.git('checkout', '-q', 'PROJ-1_1')
  line('13%')
  commit('One, again')
  f.git('checkout', '-q', 'PROJ-1_2')

  const bin = join(dirname(f.repo), 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n')
  chmodSync(join(bin, 'claude'), 0o755)
  process.env.PATH = `${bin}:${path}`

  const orca = { state: 'working' as OrcaState, terminals: [{ id: 'term-1', title: 'Claude Code' }] }
  const workspace = { id: 'ws-1', kind: 'worktree', name: 'repo', path: f.repo, branch: 'PROJ-1_2', hostId: 'local' }
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'settings:own', 'storage:own', 'secrets:own'],
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'PROJ-1_2', displayName: 'repo', terminals: [] },
      'workspace.list': { workspaces: [workspace], truncated: false },
      'terminal.create': { terminalId: 'term-1' },
      'terminal.list': () => ({ terminals: orca.terminals, truncated: false }),
      'agents.list': () => ({ agents: [{ terminalId: 'term-1', title: null, agent: 'claude', state: orca.state, stateStartedAt: 0 }] })
    }
  })
  const worker = await mountWorker(main, { host })
  stop = () => worker.deactivate()
  const readStack = async () => (await worker.request('stack.get', { key: 'PROJ-1' })) as Stack

  let kept: Agents = {}
  const follower = createFollower({
    recall: async () => kept,
    remember: (agents) => (kept = agents),
    readStack: (target) => worker.request('stack.get', target),
    isClean: async (target) => (await worker.request('repo.clean', target)).clean,
    ask: (target) => worker.request('agent.alive', target),
    showTerminal: async () => {},
    closeTerminal: async () => {},
    changed: () => {},
    show: () => {}
  })
  const never = () => Promise.reject(new Error('not in this test'))
  const runner = createRunner({
    restack: (target) => worker.request('stack.restack', target),
    resolve: (target) => worker.request('agent.resolve', target),
    follow: follower.follow,
    update: never,
    push: never,
    fix: never,
    retarget: never,
    othersOn: async () => null,
    hold: () => async () => {},
    show: () => {}
  })
  const stack = await readStack()
  await runner.start('ws-1', stack, { does: 'restack' })
  const { choices } = runner.activityIn('ws-1').result!
  assert.deepEqual(choices.map(({ label }) => label), ['Resolve with Claude Code'])
  await runner.start('ws-1', stack, choices[0] as { does: 'resolve'; action: 'restack' })

  const [{ command }] = host.callsOf('terminal.create') as { command: string }[]
  const [rebase] = command.match(/git rebase --onto .+/)!
  return {
    orca,
    follower,
    /** Does what Claude Code was asked to, up to its conflict. */
    startRebase: () => assert.throws(() => execFileSync('sh', ['-c', rebase], { cwd: f.repo, stdio: 'pipe' })),
    finishRebase() {
      line('14%')
      f.git('add', '-A')
      f.git('-c', 'core.editor=true', 'rebase', '--continue')
    },
    async look() {
      await follower.look(await readStack())
      return follower.on(stack)?.state
    }
  }
}

test('halfway through the rebase it is still at work, and once it landed it can be pushed', async () => {
  const { orca, follower, startRebase, finishRebase, look } = await handOver()
  assert.equal(await look(), 'working')
  startRebase()
  assert.equal(await look(), 'working')
  finishRebase()
  assert.equal(await look(), 'restacked')
  orca.state = 'done'
  follower.onStatus({ terminalId: 'term-1', state: 'done' })
  while ((await look()) === 'restacked') await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await look(), 'finished')
})

test('a terminal closed halfway leaves it stopped, and says so', async () => {
  const { orca, startRebase, look } = await handOver()
  startRebase()
  orca.terminals = []
  assert.equal(await look(), 'stopped')
})
