// Follows a hand-off through the real worker, on a throwaway git repo with a real conflict. Orca and Claude Code are
// stand-ins: the test does the rebase the worker asked Claude Code for.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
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

const writeTax = (folder: string, text: string) => writeFileSync(join(folder, 'tax.txt'), `${text}\n`)

/**
 * PROJ-1 with its lowest branch moved on, so that its second one changes the same line. The page has just handed it over. With
 * `isAside`, develop is checked out, so Claude Code gets a folder of its own. `prepare` is what you did in the repo before.
 */
async function startRestack({ isAside = false, prepare = () => {} }: { isAside?: boolean; prepare?: () => void } = {}) {
  f = makeFixture()
  const line = (text: string) => writeTax(f.repo, text)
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
  const checkedOut = isAside ? 'develop' : 'PROJ-1_2'
  f.git('checkout', '-q', checkedOut)
  prepare()

  const bin = join(dirname(f.repo), 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n')
  chmodSync(join(bin, 'claude'), 0o755)
  process.env.PATH = `${bin}:${path}`

  const orca = { state: 'working' as OrcaState, terminals: [{ id: 'term-1', title: 'Claude Code' }] }
  const workspace = { id: 'ws-1', kind: 'worktree', name: 'repo', path: f.repo, branch: checkedOut, hostId: 'local' }
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'settings:own', 'storage:own', 'secrets:own'],
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: checkedOut, displayName: 'repo', terminals: [] },
      'workspace.list': { workspaces: [workspace], truncated: false },
      'terminal.create': { terminalId: 'term-1' },
      'terminal.close': () => ((orca.terminals = []), {}),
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
    closeTerminal: (target) => worker.request('agent.close', target),
    giveUp: (target) => worker.request('agent.giveUp', target),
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
    giveUp: never,
    othersOn: async () => null,
    hold: () => async () => {},
    show: () => {}
  })
  const stack = await readStack()
  await runner.start('ws-1', stack, { does: 'restack' })
  const { choices } = runner.activityIn('ws-1').result!
  assert.deepEqual(choices.map(({ label }) => label), ['Resolve with Claude Code'])
  await runner.start('ws-1', stack, choices[0] as { does: 'resolve'; action: 'restack' })

  return { orca, host, worker, follower, runner, stack, readStack }
}

/** What Claude Code is then asked to do, and doing it. */
async function handOver(how: { isAside?: boolean } = {}) {
  const { orca, host, worker, follower, stack, readStack } = await startRestack(how)
  const [{ command }] = host.callsOf('terminal.create') as { command: string }[]
  const [rebase] = command.match(/git rebase --onto .+/)!
  const folder = command.match(/^cd '(.+?)' && /)?.[1]
  const at = folder ?? f.repo
  const gitThere = (...args: string[]) => f.git('-C', at, ...args)
  return {
    orca,
    follower,
    folder,
    command,
    choose: (does: 'close-agent' | 'give-up') => follower.choose(follower.on(stack)!, { does }),
    restack: () => worker.request('stack.restack', { key: 'PROJ-1' }),
    readStack,
    /** Does what Claude Code was asked to, up to its conflict. */
    startRebase: () => assert.throws(() => execFileSync('sh', ['-c', rebase], { cwd: at, stdio: 'pipe' })),
    finishRebase() {
      writeTax(at, '14%')
      gitThere('add', '-A')
      gitThere('-c', 'core.editor=true', 'rebase', '--continue')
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

test('with none of the stack checked out it works in a folder of its own, which goes with its terminal', async () => {
  const { orca, follower, folder, command, choose, readStack, startRebase, finishRebase, look } = await handOver({ isAside: true })
  assert.ok(folder && existsSync(folder))
  assert.match(command, /temporary worktree/)
  startRebase()
  assert.equal(await look(), 'working')
  assert.ok((await readStack()).entries.every((entry) => !entry.worktree), 'its branch is not taken for one in a workspace')
  finishRebase()
  orca.state = 'done'
  follower.onStatus({ terminalId: 'term-1', state: 'done' })
  while ((await look()) !== 'finished') await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(f.git('branch', '--show-current'), 'develop')
  assert.ok(existsSync(folder), 'its session is still open there')
  await choose('close-agent')
  assert.ok(!existsSync(join(f.repo, '.claude')), 'nothing is left of it')
  assert.ok((await readStack()).entries.every((entry) => !entry.behind || entry.parent === 'develop'))
})

test('closed halfway in its own folder, nothing else runs there until that is undone', async () => {
  const { orca, folder, choose, restack, startRebase, look } = await handOver({ isAside: true })
  const before = f.git('rev-parse', 'PROJ-1_2')
  startRebase()
  const meanwhile = await restack()
  assert.equal(meanwhile.kind === 'refused' && meanwhile.reason, 'claude-there')
  orca.terminals = []
  assert.equal(await look(), 'stopped')
  const after = await restack()
  assert.equal(after.kind === 'refused' && after.reason, 'left-halfway')
  await choose('give-up')
  assert.ok(!existsSync(folder!))
  assert.equal(f.git('rev-parse', 'PROJ-1_2'), before)
  assert.equal(await look(), undefined)
  assert.equal((await restack()).kind, 'conflict', 'and it can be tried again')
})

test('in a workspace it only starts when it can rebase there, and says why otherwise', async () => {
  const { host } = await startRestack({ prepare: () => void f.worktree('PROJ-1_1') })
  assert.equal(host.callsOf('terminal.create').length, 1, 'a branch that stays where it is can be open elsewhere')

  const whyNot = async (prepare: () => void) => {
    await stop?.()
    f.cleanup()
    const { host, runner } = await startRestack({ prepare })
    assert.equal(host.callsOf('terminal.create').length, 0)
    return runner.activityIn('ws-1').result!.lines.join(' ')
  }
  const onFirst = () => f.git('checkout', '-q', 'PROJ-1_1')
  assert.match(await whyNot(() => (onFirst(), f.worktree('PROJ-1_2'))), /PROJ-1_2 is also open in .*wt1/)
  // Restack itself goes ahead with these: they're on the branch that doesn't move.
  assert.match(await whyNot(() => (onFirst(), writeTax(f.repo, 'half-written'))), /Commit or stash your changes first/)
})
