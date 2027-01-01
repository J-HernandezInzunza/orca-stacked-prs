// Runs src/worker.ts over a mock host whose focused workspace points at a fixture repo.
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, hostError, mockHost as baseMockHost, mountWorker, test, type MockHostOptions } from 'orca/testing'
import { makeFakeBitbucket, pr, type FakeBitbucket, type RawPr } from './testing/fake-bitbucket'
import { ghPr, makeFakeGh, type FakeGh } from './testing/fake-gh'
import { changeOnOrigin, makeFixture, makeStack, mergeOnOrigin, type Fixture } from './testing/fixture'
import { gatherRepo } from './closeout'
import type { CheckStep } from './protocol'
import { restack } from './restack'
import { discoverStack, gitMark, runGit, type Git } from './stack'
import * as main from './worker'

let f: Fixture
let bitbucket: FakeBitbucket | null = null
let gh: FakeGh | null = null
const savedPath = process.env.PATH
const savedFetch = globalThis.fetch
afterEach(() => {
  process.env.PATH = savedPath
  globalThis.fetch = savedFetch
  f?.cleanup()
  bitbucket = null
  gh?.cleanup()
  gh = null
})

/** Bitbucket's API answering from `prs`, as the worker's `fetch`. */
function useBitbucket(prs: RawPr[]): FakeBitbucket {
  const fake = makeFakeBitbucket(prs)
  globalThis.fetch = fake.fetch as typeof fetch
  return fake
}

/** Every worker test's host is connected to Bitbucket, unless its secrets say otherwise. */
const SIGNED_IN = { bitbucket: JSON.stringify({ email: 'jo@example.com', token: 'tok' }) }
const mockHost = (options: MockHostOptions) =>
  baseMockHost({ ...options, capabilities: [...(options.capabilities ?? []), 'secrets:own'], secrets: { ...SIGNED_IN, ...options.secrets } })

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'ws-1',
  kind: 'worktree',
  name: 'PROJ-1',
  path: f.repo,
  branch: 'PROJ-1_2',
  hostId: 'local',
  ...overrides
})
const context = { workspaceId: 'ws-1', branch: 'PROJ-1_2', displayName: 'PROJ-1', terminals: [] }

async function stackFor(results: Record<string, unknown>, storage: Record<string, string> = {}) {
  const host = mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results, storage })
  const worker = await mountWorker(main, { host })
  const view = await worker.request('stack.get')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  return view
}

async function prsFor(key: string, secrets?: Record<string, string>) {
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    secrets,
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  const prs = await worker.request('prs.get', { key })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  return prs
}

test('reads the stack of the focused workspace', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const view = await stackFor({
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row({ id: 'other', path: '/nowhere', branch: 'x' }), row()], truncated: false }
  })
  assert.equal(view.kind, 'stack')
  assert.deepEqual(view.kind === 'stack' && view.entries.map((e) => e.branch), ['PROJ-1_1', 'PROJ-1_2'])
})

test("links a Jira-style key to its ticket on the Jira Cloud team the Atlassian page saved; none saved, no link", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const focused = {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row()], truncated: false }
  }
  const linked = await stackFor(focused, { jiraTeam: 'acme' })
  assert.equal(linked.kind === 'stack' && linked.ticketUrl, 'https://acme.atlassian.net/browse/PROJ-1')
  const unset = await stackFor(focused)
  assert.equal(unset.kind === 'stack' && unset.ticketUrl, null)
})

test('a key that is not a Jira issue key gets no ticket link', async () => {
  f = makeFixture()
  makeStack(f, 'stacked-prs', 2)
  const view = await stackFor(
    {
      'workspace.readContext': { ...context, branch: 'stacked-prs_2' },
      'workspace.list': { workspaces: [row({ branch: 'stacked-prs_2' })], truncated: false }
    },
    { jiraTeam: 'acme' }
  )
  assert.equal(view.kind === 'stack' && view.ticketUrl, null)
})

test('falls back to the one workspace on the same branch when the ids differ', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const view = await stackFor({
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row({ id: 'list-id-7' })], truncated: false }
  })
  assert.equal(view.kind, 'stack')
})

test('no focused workspace, an unmatched one, and one on another host', async () => {
  f = makeFixture()
  assert.deepEqual(await stackFor({ 'workspace.readContext': null }), { kind: 'none', reason: 'no-workspace' })
  assert.deepEqual(
    await stackFor({
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row({ id: 'a' }), row({ id: 'b' })], truncated: false }
    }),
    { kind: 'none', reason: 'unresolved' }
  )
  assert.deepEqual(
    await stackFor({
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row({ hostId: 'ssh:box' })], truncated: false }
    }),
    { kind: 'none', reason: 'not-local' }
  )
})

test("reads the stack PRs from Bitbucket's API, for the repo origin names", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('remote', 'set-url', 'origin', 'git@ssh.bitbucket.org:team/the-repo.git')
  bitbucket = useBitbucket([pr(5, 'PROJ-1_2', 'PROJ-1_1', 'OPEN', true)])
  const prs = await prsFor('PROJ-1')
  assert.equal(prs.kind, 'ok')
  assert.equal(prs.kind === 'ok' && prs.byBranch['PROJ-1_2']?.draft, true)
  assert.equal(bitbucket.calls[0]?.url.pathname, '/2.0/repositories/team/the-repo/pullrequests')
})

test('PRs are unavailable when origin is on no known host, or Bitbucket is not connected', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  assert.deepEqual(await prsFor('PROJ-1'), { kind: 'unavailable', reason: 'no-host' })
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/the-repo.git')
  assert.deepEqual(await prsFor('PROJ-1', { bitbucket: '' }), { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' })
})

/** A worker on a Bitbucket stack, signed out unless `secrets` say otherwise; `protection` is what Orca says of its key store. */
async function bitbucketWorker(secrets: Record<string, string> = { bitbucket: '' }, protection: 'os-keyring' | 'unavailable' = 'os-keyring') {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/the-repo.git')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    secrets,
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false },
      'secrets.protection': { status: protection }
    }
  })
  return { host, worker: await mountWorker(main, { host }) }
}

test('Connect Bitbucket checks the email and token with Bitbucket, then saves them; PRs read with them', async () => {
  bitbucket = useBitbucket([pr(5, 'PROJ-1_2', 'PROJ-1_1')])
  const { host, worker } = await bitbucketWorker()
  assert.deepEqual(await worker.request('bitbucket.connect', { email: ' jo@example.com ', token: ' new-tok ' }), { ok: true })
  assert.equal(bitbucket.calls[0]?.url.pathname, '/2.0/user')
  assert.equal(bitbucket.calls[0]?.auth, `Basic ${btoa('jo@example.com:new-tok')}`)
  assert.equal(host.data().secrets.bitbucket, JSON.stringify({ email: 'jo@example.com', token: 'new-tok' }))
  const prs = await worker.request('prs.get', { key: 'PROJ-1' })
  assert.equal(prs.kind === 'ok' && prs.host, 'Bitbucket')
  assert.equal(prs.kind === 'ok' && prs.byBranch['PROJ-1_2']?.id, 5)
  assert.equal(bitbucket.calls.at(-1)?.auth, `Basic ${btoa('jo@example.com:new-tok')}`)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Connect saves nothing when Bitbucket refuses, or when the email or token is blank', async () => {
  const { host, worker } = await bitbucketWorker()
  for (const status of [401, 403]) {
    globalThis.fetch = makeFakeBitbucket([], { status }).fetch as typeof fetch
    const result = await worker.request('bitbucket.connect', { email: 'jo@example.com', token: 'bad' })
    assert.equal(result.ok, false, String(status))
    assert.match(result.ok ? '' : result.message, status === 401 ? /rejected that email and token/ : /missing a scope/)
  }
  let called = false
  globalThis.fetch = (async () => ((called = true), new Response('{}'))) as typeof fetch
  for (const input of [{ email: ' ', token: 'tok' }, { email: 'jo@example.com', token: '' }]) {
    assert.deepEqual(await worker.request('bitbucket.connect', input), { ok: false, message: 'Enter your Atlassian email and a Bitbucket API token.' })
  }
  assert.equal(called, false, 'nothing sent for a blank field')
  assert.equal(host.data().secrets.bitbucket, '', 'nothing saved')
  await worker.deactivate()
})

test('with no key store, Connect sends nothing and saves nothing, and signed-out PRs say so', async () => {
  bitbucket = useBitbucket([])
  const { host, worker } = await bitbucketWorker({ bitbucket: '' }, 'unavailable')
  const result = await worker.request('bitbucket.connect', { email: 'jo@example.com', token: 'tok' })
  assert.match(result.ok ? '' : result.message, /no key store/)
  assert.equal(bitbucket.calls.length, 0)
  assert.equal(host.data().secrets.bitbucket, '')
  assert.deepEqual(await worker.request('prs.get', { key: 'PROJ-1' }), { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket', noKeyStore: true })
  await worker.deactivate()
})

test('Disconnect Bitbucket removes the saved token; PRs read as signed out after', async () => {
  bitbucket = useBitbucket([])
  const { host, worker } = await bitbucketWorker(SIGNED_IN)
  assert.equal((await worker.request('prs.get', { key: 'PROJ-1' })).kind, 'ok')
  assert.deepEqual(await worker.request('bitbucket.disconnect'), { ok: true })
  assert.equal('bitbucket' in host.data().secrets, false)
  assert.deepEqual(await worker.request('prs.get', { key: 'PROJ-1' }), { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' })
  await worker.deactivate()
})

test("Bitbucket's status says whether a token is saved and works, naming the email and never the token", async () => {
  bitbucket = useBitbucket([])
  const { worker } = await bitbucketWorker(SIGNED_IN)
  const connected = await worker.request('bitbucket.status')
  assert.deepEqual(connected, { state: 'connected', email: 'jo@example.com' })
  assert.equal(bitbucket.calls.at(-1)?.url.pathname, '/2.0/user', 'checked with Bitbucket, not just read from the secret')
  assert.ok(!JSON.stringify(connected).includes('tok'), 'no part of the token')

  globalThis.fetch = makeFakeBitbucket([], { status: 401 }).fetch as typeof fetch
  const refused = await worker.request('bitbucket.status')
  assert.equal(refused.state, 'rejected')
  assert.equal(refused.state === 'rejected' && refused.email, 'jo@example.com')

  globalThis.fetch = (async () => Promise.reject(new TypeError('fetch failed'))) as typeof fetch
  const offline = await worker.request('bitbucket.status')
  assert.equal(offline.state, 'unchecked', "saved, but Bitbucket couldn't be asked")
  await worker.deactivate()

  const out = await bitbucketWorker()
  assert.deepEqual(await out.worker.request('bitbucket.status'), { state: 'signed-out' })
  await out.worker.deactivate()
  const nowhere = await bitbucketWorker({ bitbucket: '' }, 'unavailable')
  assert.deepEqual(await nowhere.worker.request('bitbucket.status'), { state: 'no-key-store' })
  await nowhere.worker.deactivate()
})

test("a repo whose PRs can't be read carries why and its host into the stack's status, for the list's pills", async () => {
  const { worker } = await bitbucketWorker()
  const status = await worker.request('stacks.status', { key: 'PROJ-1' })
  assert.equal(status.kind, 'unavailable')
  assert.deepEqual(
    status.repos.map((r) => r.kind === 'unavailable' && { reason: r.reason, host: r.host }),
    [{ reason: 'signed-out', host: 'Bitbucket' }]
  )
  assert.equal(status.kind === 'unavailable' && status.reason, 'signed-out')
  await worker.deactivate()
})

test('a saved token Bitbucket now rejects reads as rejected, keeping the secret until it is replaced', async () => {
  globalThis.fetch = makeFakeBitbucket([], { status: 401 }).fetch as typeof fetch
  const { host, worker } = await bitbucketWorker(SIGNED_IN)
  assert.deepEqual(await worker.request('prs.get', { key: 'PROJ-1' }), {
    kind: 'unavailable',
    reason: 'rejected',
    host: 'Bitbucket',
    message: 'Bitbucket rejected the saved token. Connect Bitbucket again with a new one.'
  })
  assert.equal(host.data().secrets.bitbucket, SIGNED_IN.bitbucket)
  await worker.deactivate()
})

test('restacks and pushes the focused workspace through the worker', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  f.git('checkout', '-q', 'PROJ-1_2')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('stack.restack', { key: 'PROJ-1' }), { kind: 'done', moved: ['PROJ-1_2'] })
  assert.deepEqual(await worker.request('stack.push', { key: 'PROJ-1', anyway: false }), { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('focused on develop, Restack runs in the workspace that has the stack checked out, and Push in the repo', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  f.git('checkout', '-q', 'develop')
  const wt = f.worktree('PROJ-1_2')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, workspaceId: 'ws-main', branch: 'develop' },
      'workspace.list': { workspaces: [row({ id: 'ws-main', branch: 'develop' }), row({ id: 'ws-2', path: wt, branch: 'PROJ-1_2' })], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('stack.restack', { key: 'PROJ-1' }), { kind: 'done', moved: ['PROJ-1_2'] })
  assert.deepEqual(await worker.request('stack.push', { key: 'PROJ-1', anyway: false }), { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
  await worker.deactivate()
  assert.equal(f.git('branch', '--show-current'), 'develop', 'the focused folder stays on develop')
  assert.equal(f.git('-C', wt, 'branch', '--show-current'), 'PROJ-1_2', 'the workspace is back on its branch')
})

test('with none of the stack checked out, Restack and Push work all the same, and nothing else changes', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2, { push: false })
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  f.git('checkout', '-q', 'develop')
  f.commit('not pushed')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' })], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('stack.restack', { key: 'PROJ-1' }), { kind: 'done', moved: ['PROJ-1_2'] })
  assert.deepEqual(await worker.request('stack.push', { key: 'PROJ-1', anyway: false }), { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
  await worker.deactivate()
})

const project = (path: string) => ({ projects: [{ id: 'p', name: 'back', kind: 'git', hostId: 'local', path }], truncated: false })

test('stacks.list lists keys with a local branch or a workspace, never one only on origin', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  makeStack(f, 'TEAM-7', 1)
  f.git('checkout', '-q', 'develop')
  f.git('branch', '-q', '-D', 'TEAM-7_1')
  const wt = f.worktree('PROJ-1_2')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, workspaceId: 'ws-main', branch: 'develop' },
      'workspace.list': { workspaces: [row({ id: 'ws-main', branch: 'develop' }), row({ id: 'ws-2', path: wt, branch: 'PROJ-1_2' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const { stacks } = await worker.request('stacks.list')
  const lastCommitAt = Number(f.git('log', '-1', '--format=%ct', 'PROJ-1_2')) * 1000
  assert.deepEqual(stacks, [
    {
      key: 'PROJ-1',
      repos: ['back'],
      branches: ['PROJ-1_1', 'PROJ-1_2'],
      workspaces: 1,
      focused: false,
      lastCommitAt,
      authors: { mine: 2, others: [] },
      perRepo: [{ repo: 'back', branches: 2, unpushed: 0, workspaces: 1 }]
    }
  ])
  await worker.deactivate()
})

/** Commits a new file on the current branch as `author` ("Name <email>"). */
function commitAs(author: string, name: string) {
  writeFileSync(join(f.repo, name), name)
  f.git('add', name)
  f.git('commit', '-q', '-m', name, '--author', author)
}
const DANA = 'Dana Reyes <dana@example.com>'

async function listed(settings: Record<string, string> = {}): Promise<{ stacks: { key: string; authors: unknown }[]; unmatched: string[]; noBase?: string[] }> {
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings,
    results: {
      'workspace.readContext': { ...context, workspaceId: 'ws-main', branch: 'develop' },
      'workspace.list': { workspaces: [row({ id: 'ws-main', branch: 'develop' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const { stacks, unmatched, noBase } = await worker.request('stacks.list')
  await worker.deactivate()
  return { stacks: stacks.map(({ key, authors }) => ({ key, authors })), unmatched, noBase }
}

test("stacks.list counts each stack's commits off the default branch by author, yours by user.email", async () => {
  f = makeFixture()
  makeStack(f, 'MINE-1', 2)
  // You're the committer of her commits, as after you restack them; she stays the author.
  f.git('checkout', '-q', '-b', 'DANA-1_1', 'develop')
  commitAs(DANA, 'd1')
  f.git('checkout', '-q', '-b', 'DANA-1_2')
  commitAs(DANA, 'd2')
  f.git('checkout', '-q', '-b', 'MIX-1_1', 'develop')
  f.commit('m1')
  commitAs(DANA, 'm2')
  commitAs('Sam Okafor <sam@example.com>', 'm3')
  commitAs(DANA, 'm4')
  // A fresh branch at the default branch's tip has nothing of anyone's.
  f.git('checkout', '-q', '-b', 'FRESH-1_1', 'develop')
  f.git('checkout', '-q', 'develop')

  const { stacks, unmatched } = await listed()
  assert.deepEqual(stacks, [
    { key: 'DANA-1', authors: { mine: 0, others: [{ name: 'Dana Reyes', commits: 2 }] } },
    { key: 'FRESH-1', authors: { mine: 0, others: [] } },
    { key: 'MINE-1', authors: { mine: 2, others: [] } },
    { key: 'MIX-1', authors: { mine: 1, others: [{ name: 'Dana Reyes', commits: 2 }, { name: 'Sam Okafor', commits: 1 }] } }
  ])
  assert.deepEqual(unmatched, [])
})

test('a stack merged with merge commits has no commits left, so its branch tips tell whose it is', async () => {
  f = makeFixture()
  makeStack(f, 'MINE-1', 1)
  f.git('checkout', '-q', '-b', 'DANA-1_1', 'develop')
  commitAs(DANA, 'd1')
  f.git('push', '-q', '-u', 'origin', 'DANA-1_1')
  f.git('checkout', '-q', 'develop')
  mergeOnOrigin(f, 'MINE-1_1', 'develop', { deleteSource: false })
  mergeOnOrigin(f, 'DANA-1_1', 'develop', { deleteSource: false })

  const { stacks } = await listed()
  assert.deepEqual(stacks, [
    { key: 'DANA-1', authors: { mine: 0, others: [{ name: 'Dana Reyes', commits: 1 }] } },
    { key: 'MINE-1', authors: { mine: 1, others: [] } }
  ])
})

test("a repo where user.email matches no commit doesn't sort its stacks by owner, and says so", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', 'develop')
  f.git('config', 'user.email', 'someone-else@example.com')

  const { stacks, unmatched } = await listed()
  assert.deepEqual(stacks, [{ key: 'PROJ-1', authors: null }])
  assert.deepEqual(unmatched, ['back'])
})

test("stack.get says who wrote the stack, focused or opened by key", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  commitAs(DANA, 'd1')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings: { emails: 'jo@old.example' },
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const authors = { mine: 1, others: [{ name: 'Dana Reyes', commits: 1 }] }
  const focused = await worker.request('stack.get')
  assert.deepEqual(focused.kind === 'stack' && focused.authors, authors)
  const keyed = await worker.request('stack.get', { key: 'PROJ-1' })
  assert.deepEqual(keyed.kind === 'stack' && keyed.authors, authors)
  await worker.deactivate()
})

/** A worker on the fixture, focused on develop, with `claims` in the plugin's storage. */
async function workerWith(claims: Record<string, string> = {}) {
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    storage: { claims },
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  return mountWorker(main, { host })
}

test("Close out refuses a stack that isn't yours: none of your commits, or shared and unclaimed", async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'DANA-1_1')
  commitAs(DANA, 'd1')
  f.git('checkout', '-q', '-b', 'MIX-1_1', 'develop')
  f.commit('m1')
  commitAs(DANA, 'm2')
  f.git('checkout', '-q', 'develop')

  const worker = await workerWith()
  const theirs = await worker.request('closeout.check', { key: 'DANA-1' })
  assert.deepEqual(theirs.view, { kind: 'not-yours', message: "DANA-1 is Dana Reyes's: none of its commits are yours, so closing it out is theirs to do." })
  assert.deepEqual(theirs.steps, [], 'refused before anything is checked')
  const shared = await worker.request('closeout.check', { key: 'MIX-1' })
  assert.deepEqual(shared.view, { kind: 'not-yours', message: 'MIX-1 has commits by you and Dana Reyes. Claim it as yours on its page to close it out.' })
  const tip = f.git('rev-parse', 'DANA-1_1')
  assert.deepEqual(await worker.request('closeout.delete', { key: 'DANA-1', repo: 'back', branch: 'DANA-1_1', side: 'local', tip, optIn: false }), {
    ok: false,
    message: "DANA-1 is Dana Reyes's: none of its commits are yours, so closing it out is theirs to do."
  })
  assert.equal(f.git('rev-parse', 'DANA-1_1'), tip, 'kept')
  await worker.deactivate()

  const claimed = await workerWith({ 'MIX-1': 'mine', 'DANA-1': 'mine' })
  assert.notEqual((await claimed.request('closeout.check', { key: 'MIX-1' })).view.kind, 'not-yours', 'claimed as yours')
  assert.equal((await claimed.request('closeout.check', { key: 'DANA-1' })).view.kind, 'not-yours', 'only a shared stack can be claimed')
  await claimed.deactivate()
})

test('on a repo whose default is trunk, the list, the stack and Close out all use it', async () => {
  f = makeFixture('trunk')
  f.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  makeStack(f, 'MINE-1', 1)
  f.git('checkout', '-q', 'trunk')

  assert.deepEqual((await listed()).stacks, [{ key: 'MINE-1', authors: { mine: 1, others: [] } }])
  const view = await discoverStack(runGit, f.repo, 'MINE-1')
  assert.equal(view.kind === 'stack' && view.defaultBranch, 'trunk')
  const facts = await gatherRepo(runGit, { name: 'back', path: f.repo, key: 'MINE-1', prs: null })
  assert.equal(facts.defaultBranch, 'trunk')
})

test("with no base, whose a stack is can't be told, so Close out and Forget refuse", async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'DANA-1_1')
  commitAs(DANA, 'd1')
  f.git('checkout', '-q', 'develop')
  f.git('config', 'stacked-prs.base', 'devleop')
  const tip = f.git('rev-parse', 'DANA-1_1')

  const { unmatched, noBase } = await listed()
  assert.deepEqual([unmatched, noBase], [[], ['back']], "the base is what's missing, not your email")

  const worker = await workerWith()
  for (const mode of [undefined, 'forget'] as const) {
    const { view } = await worker.request('closeout.check', { key: 'DANA-1', ...(mode && { mode }) })
    assert.equal(view.kind, 'not-yours')
    assert.match(view.kind === 'not-yours' ? view.message : '', /^No base branch found on origin for back/)
    const deleted = await worker.request('closeout.delete', { key: 'DANA-1', repo: 'back', branch: 'DANA-1_1', side: 'local', tip, optIn: false, ...(mode && { mode }) })
    assert.equal(deleted.ok, false)
  }
  assert.equal(f.git('rev-parse', 'DANA-1_1'), tip, 'kept')
  await worker.deactivate()
})

test("Forget plans and deletes only the local copies of a stack that isn't yours, and never touches origin", async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'DANA-1_1')
  commitAs(DANA, 'd1')
  f.git('push', '-q', '-u', 'origin', 'DANA-1_1')
  // Her second branch has a commit origin doesn't: kept unless deleted anyway.
  f.git('checkout', '-q', '-b', 'DANA-1_2')
  commitAs(DANA, 'd2')
  f.git('checkout', '-q', 'develop')
  makeStack(f, 'MINE-1', 1)
  f.git('checkout', '-q', 'develop')
  const tip1 = f.git('rev-parse', 'DANA-1_1')
  const tip2 = f.git('rev-parse', 'DANA-1_2')

  const worker = await workerWith()
  const check = await worker.request('closeout.check', { key: 'DANA-1', mode: 'forget' })
  assert.ok(!check.steps.some((step) => step.id === 'prs'), 'Forget reads no PRs')
  assert.equal(check.view.kind, 'plan')
  if (check.view.kind !== 'plan') return
  assert.equal(check.view.mode, 'forget')
  assert.deepEqual(
    check.view.branches.map((b) => [b.branch, b.local.action, b.origin.action]),
    [
      ['DANA-1_1', 'delete', 'skip'],
      ['DANA-1_2', 'keep', 'skip']
    ]
  )

  const del = (branch: string, side: 'local' | 'origin', tip: string, anyway = false) =>
    worker.request('closeout.delete', { key: 'DANA-1', repo: 'back', branch, side, tip, optIn: false, anyway, mode: 'forget' })
  assert.deepEqual(await del('DANA-1_1', 'origin', tip1), { ok: false, message: "Forget never deletes origin's copy." })
  assert.deepEqual(await del('DANA-1_2', 'local', tip2), { ok: false, message: 'DANA-1_2 is kept (not-on-origin); check again.' })
  assert.deepEqual(await del('DANA-1_1', 'local', tip1), { ok: true, restore: `git branch DANA-1_1 ${tip1}` })
  assert.deepEqual(await del('DANA-1_2', 'local', tip2, true), { ok: true, restore: `git branch DANA-1_2 ${tip2}` })
  assert.equal(f.git('branch', '--list', 'DANA-1_*'), '', 'both local copies gone')
  assert.equal(f.git('rev-parse', 'refs/remotes/origin/DANA-1_1'), tip1, "origin's copy untouched")

  const mine = await worker.request('closeout.check', { key: 'MINE-1', mode: 'forget' })
  assert.deepEqual(mine.view, { kind: 'not-yours', message: "MINE-1 has your commits, so it's yours to close out, not forget." })
  assert.deepEqual(await worker.request('closeout.delete', { key: 'MINE-1', repo: 'back', branch: 'MINE-1_1', side: 'local', tip: f.git('rev-parse', 'MINE-1_1'), optIn: false, mode: 'forget' }), {
    ok: false,
    message: "MINE-1 has your commits, so it's yours to close out, not forget."
  })
  await worker.deactivate()
})

test('Forget waits for a shared stack to be claimed as not yours', async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'MIX-1_1')
  f.commit('m1')
  commitAs(DANA, 'm2')
  f.git('checkout', '-q', 'develop')
  const unclaimed = await workerWith()
  assert.deepEqual((await unclaimed.request('closeout.check', { key: 'MIX-1', mode: 'forget' })).view, {
    kind: 'not-yours',
    message: 'MIX-1 has commits by you and Dana Reyes. Claim it as not yours on its page to forget it.'
  })
  await unclaimed.deactivate()
  const claimed = await workerWith({ 'MIX-1': 'not-mine' })
  assert.equal((await claimed.request('closeout.check', { key: 'MIX-1', mode: 'forget' })).view.kind, 'plan')
  await claimed.deactivate()
})

test('commits under your other emails, from the setting, count as yours', async () => {
  f = makeFixture()
  f.git('checkout', '-q', '-b', 'OLD-1_1')
  commitAs('Jo <JO@old.example>', 'o1')
  f.commit('o2')
  f.git('checkout', '-q', '-b', 'DANA-1_1', 'develop')
  commitAs(DANA, 'd1')
  f.git('checkout', '-q', 'develop')

  const without = await listed()
  assert.deepEqual(without.stacks.find((s) => s.key === 'OLD-1')?.authors, { mine: 1, others: [{ name: 'Jo', commits: 1 }] })
  const { stacks } = await listed({ emails: 'jo@old.example\n  other@x.example, ' })
  assert.deepEqual(stacks, [
    { key: 'DANA-1', authors: { mine: 0, others: [{ name: 'Dana Reyes', commits: 1 }] } },
    { key: 'OLD-1', authors: { mine: 2, others: [] } }
  ])
})

test('the setting alone is enough to know you, with no user.email', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', 'develop')
  f.git('config', 'user.email', 'someone-else@example.com')

  const { stacks, unmatched } = await listed({ emails: 't@example.com' })
  assert.deepEqual(stacks, [{ key: 'PROJ-1', authors: { mine: 1, others: [] } }])
  assert.deepEqual(unmatched, [])
})

test('stacks.status counts the PRs of every branch, and says why when they can\'t be read', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  const results = {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row()], truncated: false },
    'project.list': project(f.repo)
  }
  const plain = await mountWorker(main, { host: mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results }) })
  assert.deepEqual(await plain.request('stacks.status', { key: 'PROJ-1' }), {
    kind: 'unavailable',
    message: "back isn't on Bitbucket or GitHub.",
    reason: 'no-host',
    repos: [{ repo: 'back', kind: 'unavailable', message: "back isn't on Bitbucket or GitHub.", reason: 'no-host' }]
  })
  await plain.deactivate()

  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
  bitbucket = useBitbucket([pr(1, 'PROJ-1_1', 'develop', 'MERGED'), pr(2, 'PROJ-1_2', 'PROJ-1_1', 'OPEN')])
  const worker = await mountWorker(main, { host: mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results }) })
  assert.deepEqual(await worker.request('stacks.status', { key: 'PROJ-1' }), {
    kind: 'ok',
    open: 1,
    merged: 1,
    declined: 0,
    none: 1,
    host: 'Bitbucket',
    repos: [{ repo: 'back', kind: 'ok', open: 1, merged: 1, declined: 0, none: 1, host: 'Bitbucket' }]
  })
  await worker.deactivate()
})

/**
 * Puts a fake gh listing `prs` first on PATH, then points origin's fetch URL at github.com (pushes still
 * go to the fixture's own origin). In that order, so the worker can never reach the real gh.
 */
function onGitHub(prs: unknown[]): FakeGh {
  gh = makeFakeGh(prs)
  process.env.PATH = `${gh.binDir}:${process.env.PATH}`
  const bare = f.git('remote', 'get-url', 'origin')
  f.git('remote', 'set-url', 'origin', 'git@github.com:me/back.git')
  f.git('remote', 'set-url', '--push', 'origin', bare)
  return gh
}

test("a GitHub stack's PRs and status come from gh, using the origin remote", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  const fake = onGitHub([
    ghPr(1, 'PROJ-1_1', 'develop', 'MERGED'),
    ghPr(2, 'PROJ-1_2', 'PROJ-1_1', 'OPEN', { isDraft: true }),
    ghPr(3, 'PROJ-1_3', 'PROJ-1_2', 'CLOSED')
  ])
  const prs = await prsFor('PROJ-1')
  assert.equal(prs.kind, 'ok')
  assert.deepEqual(prs.kind === 'ok' && [prs.byBranch['PROJ-1_2']?.draft, prs.byBranch['PROJ-1_2']?.host], [true, 'GitHub'])
  const args = fake.args() ?? []
  assert.equal(args[args.indexOf('-R') + 1], 'me/back')
  assert.equal(args[args.indexOf('--search') + 1], 'head:PROJ-1_')

  const results = { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false }, 'project.list': project(f.repo) }
  const worker = await mountWorker(main, { host: mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results }) })
  assert.deepEqual(await worker.request('stacks.status', { key: 'PROJ-1' }), {
    kind: 'ok',
    open: 1,
    merged: 1,
    declined: 1,
    none: 0,
    host: 'GitHub',
    repos: [{ repo: 'back', kind: 'ok', open: 1, merged: 1, declined: 1, none: 0, host: 'GitHub' }]
  })
  await worker.deactivate()
})

test('a finished GitHub stack is offered Close out; an origin delete keeps a branch a PR still targets, in GitHub\'s words', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const tip1 = f.git('rev-parse', 'PROJ-1_1')
  const tip2 = f.git('rev-parse', 'PROJ-1_2')
  f.git('checkout', '-q', 'develop')
  onGitHub([
    ghPr(1, 'PROJ-1_1', 'develop', 'MERGED', { headRefOid: tip1 }),
    ghPr(2, 'PROJ-1_2', 'PROJ-1_1', 'CLOSED', { headRefOid: tip2 }),
    ghPr(7, 'hotfix', 'PROJ-1_1', 'OPEN')
  ])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const plan = await worker.request('closeout.plan', { key: 'PROJ-1' })
  assert.equal(plan.kind, 'plan', 'every PR is merged or closed')
  assert.deepEqual(plan.kind === 'plan' && plan.branches.map((b) => b.pr), [
    { id: 1, state: 'MERGED', host: 'GitHub' },
    { id: 2, state: 'DECLINED', host: 'GitHub' }
  ])
  const del = (branch: string, side: 'local' | 'origin', tip: string) =>
    worker.request('closeout.delete', { key: 'PROJ-1', repo: 'back', branch, side, tip, optIn: false })
  assert.deepEqual(await del('PROJ-1_1', 'origin', tip1), { ok: false, message: 'PR #7 still targets PROJ-1_1, so it was kept.' })
  assert.deepEqual(await del('PROJ-1_2', 'local', tip2), { ok: false, message: "PROJ-1_2's PR was closed; tick it to delete it." })
  await worker.deactivate()
})

test('pr.retarget changes a GitHub PR\'s base through gh pr edit', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  const fake = onGitHub([ghPr(54, 'PROJ-1_3', 'develop')])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': { ...context, branch: 'PROJ-1_3' }, 'workspace.list': { workspaces: [row({ branch: 'PROJ-1_3' })], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('pr.retarget', { key: 'PROJ-1', branch: 'PROJ-1_3' }), { ok: true, id: 54, destination: 'PROJ-1_2' })
  await worker.deactivate()
  assert.deepEqual(fake.calls().find((c) => c[1] === 'edit'), ['pr', 'edit', '54', '-R', 'me/back', '--base', 'PROJ-1_2'])
})

test('the first read after a run that was cut off puts the workspace it left on no branch back', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('fix')
  f.git('checkout', '-q', 'PROJ-1_2')
  const cutOff: Git = async (...call) => {
    const result = await runGit(...call)
    if (call[1].includes('update-ref')) throw new Error('cut off')
    return result
  }
  await assert.rejects(restack(cutOff, f.repo), /cut off/)
  assert.equal(f.git('branch', '--show-current'), '')
  const view = await stackFor({ 'workspace.readContext': { ...context, branch: '' }, 'workspace.list': { workspaces: [row({ branch: '' })], truncated: false } })
  assert.equal(view.kind === 'stack' && view.current, 'PROJ-1_2')
  assert.equal(f.git('status', '--porcelain'), '')
})

test('stack.get by key reads where Restack would run, or with nothing checked out says so; a key with no branches is gone', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  const host = (workspaces: unknown[]) =>
    mockHost({
      capabilities: ['workspace:read', 'settings:own', 'storage:own'],
      results: {
        'workspace.readContext': { ...context, workspaceId: 'ws-main', branch: 'develop' },
        'workspace.list': { workspaces, truncated: false },
        'project.list': project(f.repo)
      }
    })
  const main_ = row({ id: 'ws-main', branch: 'develop' })

  const bare = await mountWorker(main, { host: host([main_]) })
  const unchecked = await bare.request('stack.get', { key: 'PROJ-1' })
  assert.equal(unchecked.kind === 'stack' && unchecked.current, null)
  assert.deepEqual(unchecked.kind === 'stack' && unchecked.entries.map((e) => [e.branch, e.worktree]), [['PROJ-1_1', null], ['PROJ-1_2', null]])
  assert.deepEqual(await bare.request('stack.get', { key: 'NONE-1' }), { kind: 'gone', key: 'NONE-1' })
  await bare.deactivate()

  const wt = f.worktree('PROJ-1_2')
  const checked = await mountWorker(main, { host: host([main_, row({ id: 'ws-2', path: wt, branch: 'PROJ-1_2' })]) })
  const read = await checked.request('stack.get', { key: 'PROJ-1' })
  assert.equal(read.kind === 'stack' && read.current, 'PROJ-1_2', 'read in the workspace that has it')
  assert.ok(read.kind === 'stack' && read.entries.every((e) => e.worktree === null), "so it isn't another worktree's")
  await checked.deactivate()
})

test("restack and push refuse a key no local repo has instead of acting", async () => {
  f = makeFixture()
  const host = mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results: { 'workspace.readContext': null } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('stack.restack', { key: 'PROJ-1' }), {
    kind: 'refused',
    reason: 'no-stack',
    detail: "No local repo has PROJ-1's branches."
  })
  assert.deepEqual(await worker.request('stack.push', { key: 'PROJ-1', anyway: false }), { pushed: [], failed: [] })
  await worker.deactivate()
})

test('logs what each action did, for the plugin log', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('stack.restack', { key: 'PROJ-1' })
  await worker.request('stack.push', { key: 'PROJ-1', anyway: false })
  assert.ok(worker.logs.some((l) => /restack .*done/.test(l)), worker.logs.join('\n'))
  assert.ok(worker.logs.some((l) => /push .*pushed/.test(l)), worker.logs.join('\n'))
  await worker.deactivate()
})

test('posts each branch step to the panel while restacking and pushing', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  f.commit('review-fix')
  f.git('checkout', '-q', 'PROJ-1_2')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('stack.restack', { key: 'PROJ-1' })
  await worker.request('stack.push', { key: 'PROJ-1', anyway: false })
  const steps = worker.posts
    .filter((p) => p.event === 'stack.progress')
    .map((p) => {
      const e = p.payload as { branch: string; phase: string }
      return `${e.branch} ${e.phase}`
    })
  assert.deepEqual(steps, [
    'PROJ-1_2 rebasing',
    'PROJ-1_2 rebased',
    'PROJ-1_1 pushing',
    'PROJ-1_1 pushed',
    'PROJ-1_2 pushing',
    'PROJ-1_2 pushed'
  ])
  await worker.deactivate()
})

test('stack.update fetches and lands the stack on the new develop, posting progress; stack.fetch just fetches', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  // A teammate moved develop on origin after our last fetch.
  const seen = f.git('rev-parse', 'refs/remotes/origin/develop')
  f.git('checkout', '-q', 'develop')
  f.commit('teammate-change')
  f.git('push', '-q', 'origin', 'develop')
  f.git('update-ref', 'refs/remotes/origin/develop', seen)
  f.git('checkout', '-q', 'PROJ-1_2')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('stack.fetch', { key: 'PROJ-1' }), { ok: true })
  f.git('update-ref', 'refs/remotes/origin/develop', seen)
  const result = await worker.request('stack.update', { key: 'PROJ-1' })
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_1', 'PROJ-1_2'], dropped: [] })
  assert.ok(worker.posts.some((p) => p.event === 'stack.progress'))
  assert.ok(worker.logs.some((l) => /update .*done/.test(l)), worker.logs.join('\n'))
  await worker.deactivate()
})

/** A stack where _1 and _2 both changed the same file after the split, so a restack conflicts. */
function conflictingStack() {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'PROJ-1_1')
  writeFileSync(join(f.repo, 'PROJ-1-2'), 'from _1')
  f.git('add', 'PROJ-1-2')
  f.git('commit', '-q', '-m', 'clash')
  f.git('checkout', '-q', 'PROJ-1_2')
}

/** A stand-in `claude` first on PATH, so the worker finds Claude Code without the real one; its path. */
function fakeClaudeOnPath(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stacked-prs-claude-')))
  writeFileSync(join(dir, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(dir, 'claude'), 0o755)
  process.env.PATH = `${dir}:${savedPath}`
  return join(dir, 'claude')
}

const agentHost = (created: unknown, conflicts?: 'ask' | 'auto' | 'never') =>
  mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own', 'terminal:send', 'agent:read', 'workspace:write'],
    ...(conflicts && { settings: { conflicts } }),
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false },
      'terminal.create': created
    }
  })

test('set to start automatically, a conflict starts Claude Code in a new terminal of the workspace, with the prompt on its command line', async () => {
  conflictingStack()
  const claude = fakeClaudeOnPath()
  const host = agentHost({ terminalId: 'term-9' }, 'auto')
  const worker = await mountWorker(main, { host })
  const result = await worker.request('stack.restack', { key: 'PROJ-1' })
  assert.equal(result.kind, 'conflict')
  assert.deepEqual(result.kind === 'conflict' && result.agent, { terminalId: 'term-9', branches: ['PROJ-1_2'], workspaceId: 'ws-1' })
  assert.deepEqual(host.callsOf('agent.launch'), [], "Orca's launcher can lose the prompt; it isn't used")
  const [params] = host.callsOf('terminal.create') as { workspaceId: string; title: string; command: string }[]
  assert.equal(params.workspaceId, 'ws-1')
  assert.match(params.title, /Claude Code/)
  assert.ok(params.command.startsWith(`'${claude}' '`), 'the claude the worker found, so the terminal needs no PATH of its own')
  for (const part of [/1\. git rebase --onto PROJ-1_1 [0-9a-f]{40} PROJ-1_2/, /git checkout PROJ-1_2/, /never push/i, /ask/i]) {
    assert.match(params.command, part)
  }
  const resolving = worker.posts.filter((p) => p.event === 'stack.progress' && (p.payload as { phase: string }).phase === 'resolving')
  assert.equal(resolving.length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('if Claude Code cannot start, the conflict is reported with why', async () => {
  conflictingStack()
  fakeClaudeOnPath()
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own', 'workspace:write', 'agent:read'],
    settings: { conflicts: 'auto' },
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('stack.restack', { key: 'PROJ-1' })
  assert.equal(result.kind, 'conflict')
  assert.equal(result.kind === 'conflict' && result.agent, undefined)
  assert.match(result.kind === 'conflict' ? result.agentError ?? '' : '', /.+/)
  await worker.deactivate()
})

test('by default a conflict only offers Claude Code; agent.resolve, once asked, redoes the rebase and starts it', async () => {
  conflictingStack()
  fakeClaudeOnPath()
  const host = agentHost({ terminalId: 'term-9' })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('stack.restack', { key: 'PROJ-1' })
  assert.equal(result.kind, 'conflict')
  assert.equal(result.kind === 'conflict' && result.claude, 'available')
  assert.equal(result.kind === 'conflict' && result.agent, undefined)
  assert.deepEqual(host.callsOf('terminal.create'), [], 'nothing started without a yes')
  assert.equal(f.git('rev-parse', '--abbrev-ref', 'HEAD'), 'PROJ-1_2', 'aborted: the repo is as it was')

  const resolved = await worker.request('agent.resolve', { key: 'PROJ-1', action: 'restack' })
  assert.deepEqual(resolved.kind === 'conflict' && resolved.agent, { terminalId: 'term-9', branches: ['PROJ-1_2'], workspaceId: 'ws-1' })
  const [params] = host.callsOf('terminal.create') as { command: string }[]
  assert.match(params.command, /1\. git rebase --onto PROJ-1_1 [0-9a-f]{40} PROJ-1_2/, 'the plan re-derived from git, not taken from the panel')
  await worker.deactivate()
})

test('set to never, a conflict offers nothing', async () => {
  conflictingStack()
  fakeClaudeOnPath()
  const host = agentHost({ terminalId: 'term-9' }, 'never')
  const worker = await mountWorker(main, { host })
  const result = await worker.request('stack.restack', { key: 'PROJ-1' })
  assert.equal(result.kind === 'conflict' && result.claude, 'off')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('agent.focus jumps to the agent terminal', async () => {
  f = makeFixture()
  const host = agentHost({ terminalId: 'term-9' })
  const worker = await mountWorker(main, { host })
  await worker.request('agent.focus', { terminalId: 'term-9' })
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'term-9' }])
  await worker.deactivate()
})

test('the command-line prompt survives quotes: it round-trips through the shell unchanged', async () => {
  const { execFileSync } = await import('node:child_process')
  const { shellQuote } = await import('./worker')
  const text = "it's a \"test\" with $HOME, `ticks` and\nnew lines"
  assert.equal(execFileSync('/bin/sh', ['-c', `printf %s ${shellQuote(text)}`], { encoding: 'utf8' }), text)
})

test('agent.close closes the agent terminal; one that is already gone just reports not closed', async () => {
  f = makeFixture()
  const host = agentHost({ terminalId: 'term-9' })
  host.respond('terminal.close', { closed: true })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('agent.close', { terminalId: 'term-9' }), { closed: true })
  assert.deepEqual(host.callsOf('terminal.close'), [{ terminalId: 'term-9' }])
  await worker.deactivate()

  const gone = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own', 'terminal:send', 'agent:read', 'workspace:write'],
    results: {
      'terminal.close': () => {
        throw hostError('action_failed', 'no such terminal')
      }
    }
  })
  const again = await mountWorker(main, { host: gone })
  assert.deepEqual(await again.request('agent.close', { terminalId: 'gone' }), { closed: false })
  await again.deactivate()
})

test('agent.alive says whether the agent terminal still exists in the workspace', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false },
      'terminal.list': { terminals: [{ id: 'term-1' }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('agent.alive', { key: 'PROJ-1', terminalId: 'term-1' }), { alive: true })
  assert.deepEqual(await worker.request('agent.alive', { key: 'PROJ-1', terminalId: 'gone' }), { alive: false })
  await worker.deactivate()
})

test("agent.alive carries Orca's state for the agent's terminal, and leaves it out when Orca can't say", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const results = {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row()], truncated: false },
    'terminal.list': { terminals: [{ id: 'term-1' }, { id: 'term-2' }], truncated: false }
  }
  const agents = { agents: [{ terminalId: 'term-1', title: null, agent: 'claude', state: 'done', stateStartedAt: 1 }] }
  const host = mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own', 'agent:read'], results: { ...results, 'agents.list': agents } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('agent.alive', { key: 'PROJ-1', terminalId: 'term-1' }), { alive: true, state: 'done' })
  assert.deepEqual(await worker.request('agent.alive', { key: 'PROJ-1', terminalId: 'term-2' }), { alive: true })
  await worker.deactivate()
  const refusing = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own', 'agent:read'],
    results: { ...results, 'agents.list': () => { throw hostError('invalid_params') } }
  })
  const older = await mountWorker(main, { host: refusing })
  assert.deepEqual(await older.request('agent.alive', { key: 'PROJ-1', terminalId: 'term-1' }), { alive: true })
  await older.deactivate()
})

test('repo.clean is false while the working tree has changes, and when there is no workspace folder', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const focused = { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  const worker = await mountWorker(main, { host: mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results: focused }) })
  assert.deepEqual(await worker.request('repo.clean', { key: 'PROJ-1' }), { clean: true })
  writeFileSync(join(f.repo, 'half-resolved.txt'), 'x')
  assert.deepEqual(await worker.request('repo.clean', { key: 'PROJ-1' }), { clean: false })
  await worker.deactivate()

  const nowhere = await mountWorker(main, {
    host: mockHost({
      capabilities: ['workspace:read', 'settings:own', 'storage:own'],
      results: { 'workspace.readContext': null, 'project.list': { projects: [], truncated: false } }
    })
  })
  assert.deepEqual(await nowhere.request('repo.clean', { key: 'PROJ-1' }), { clean: false })
  await nowhere.deactivate()
})

async function retargetWith(prs: RawPr[], branch: string) {
  bitbucket = useBitbucket(prs)
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('pr.retarget', { key: 'PROJ-1', branch })
  await worker.deactivate()
  return result
}

test('pr.retarget points an open PR at the branch below, worked out from git, not the panel', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/the-repo.git')
  const result = await retargetWith([pr(54, 'PROJ-1_3', 'develop')], 'PROJ-1_3')
  assert.deepEqual(result, { ok: true, id: 54, destination: 'PROJ-1_2' })
  const edit = bitbucket?.calls.find((c) => c.method === 'PUT')
  assert.equal(edit?.url.pathname, '/2.0/repositories/team/the-repo/pullrequests/54')
  assert.deepEqual((edit?.body as { destination: unknown }).destination, { branch: { name: 'PROJ-1_2' } })
})

test('pr.retarget refuses when there is nothing to fix or nowhere safe to point', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('unpushed')
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/the-repo.git')
  const cases: [RawPr[], string, RegExp][] = [
    [[pr(53, 'PROJ-1_2', 'PROJ-1_1')], 'PROJ-1_2', /already targets/],
    [[pr(52, 'PROJ-1_1', 'main', 'MERGED')], 'PROJ-1_1', /not open/],
    [[], 'PROJ-1_2', /no PR/i],
    [[pr(55, 'PROJ-1_4', 'develop')], 'PROJ-1_4', /not part of this stack/]
  ]
  for (const [prs, branch, why] of cases) {
    const result = await retargetWith(prs, branch)
    assert.equal(result.ok, false, branch)
    assert.match(result.ok ? '' : result.message, why)
    assert.ok(!bitbucket?.calls.some((c) => c.method === 'PUT'), 'no edit sent')
  }
})

test('pr.retarget refuses to point at a parent that is not on origin yet', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  f.git('checkout', '-q', '-b', 'PROJ-1_2')
  f.commit('unpushed parent')
  f.git('checkout', '-q', '-b', 'PROJ-1_3')
  f.commit('child')
  f.git('push', '-q', 'origin', 'PROJ-1_3')
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/the-repo.git')
  const result = await retargetWith([pr(56, 'PROJ-1_3', 'develop')], 'PROJ-1_3')
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.message, /PROJ-1_2 isn't on origin/)
})


test('stack.fix keeps a PR merged into its parent through the worker, and logs it', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('stack.push', { key: 'PROJ-1', anyway: false }), {
    pushed: [],
    failed: [],
    mergedInto: [{ branch: 'PROJ-1_2', into: 'PROJ-1_1' }]
  })
  const kept = await worker.request('stack.fix', { key: 'PROJ-1', branch: 'PROJ-1_2', fix: 'keep-merge' })
  assert.equal(kept.ok, true)
  assert.equal(f.git('rev-parse', 'PROJ-1_1'), f.git('rev-parse', 'refs/remotes/origin/PROJ-1_1'))
  assert.ok(worker.logs.some((l) => /keep-merge PROJ-1_2 .*"ok":true/.test(l)), worker.logs.join('\n'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test("closeout.plan reads every local repo with the key's branches, and every workspace on them", async () => {
  f = makeFixture()
  const other = makeFixture()
  try {
    makeStack(f, 'PROJ-1', 2)
    other.git('checkout', '-q', '-b', 'PROJ-1_3')
    other.commit('three')
    other.git('push', '-q', '-u', 'origin', 'PROJ-1_3')
    other.git('checkout', '-q', 'develop')
    const wt = other.worktree('PROJ-1_3')
    f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
    other.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/front.git')
    const tip = (fx: Fixture, ref: string) => fx.git('rev-parse', ref)
    bitbucket = useBitbucket([
      pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, tip(f, 'PROJ-1_1')),
      pr(2, 'PROJ-1_2', 'develop', 'MERGED', false, tip(f, 'PROJ-1_2')),
      pr(3, 'PROJ-1_3', 'develop', 'MERGED', false, tip(other, 'PROJ-1_3'))
    ])

    const host = mockHost({
      capabilities: ['workspace:read', 'settings:own', 'storage:own'],
      settings: { orcaCli: true },
      results: {
        'workspace.readContext': context,
        'workspace.list': {
          workspaces: [row(), row({ id: 'ws-3', path: wt, branch: 'PROJ-1_3' }), row({ id: 'ws-x', path: '/nowhere', branch: 'OTHER-1_1' })],
          truncated: false
        },
        'project.list': {
          projects: [
            { id: 'p-back', name: 'back', kind: 'git', hostId: 'local', path: f.repo },
            { id: 'p-front', name: 'front', kind: 'git', hostId: 'local', path: other.repo },
            { id: 'p-notes', name: 'notes', kind: 'folder', hostId: 'local', path: '/nowhere' }
          ],
          truncated: false
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const plan = await worker.request('closeout.plan', { key: 'PROJ-1' })
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    assert.equal(plan.kind, 'plan')
    if (plan.kind !== 'plan') return
    assert.deepEqual(
      plan.branches.map((b) => [b.repo, b.branch, b.local.action, b.origin.action]),
      [
        ['back', 'PROJ-1_1', 'delete', 'delete'],
        ['back', 'PROJ-1_2', 'delete', 'delete'],
        ['front', 'PROJ-1_3', 'delete', 'delete']
      ],
      'checked out, but clean in the main folder or an Orca workspace: moved off first, so they go too'
    )
    assert.deepEqual(
      plan.releases.map((r) => [r.repo, r.branch, r.main, r.action === 'release' && r.to]),
      [
        ['back', 'PROJ-1_2', true, 'develop'],
        ['front', 'PROJ-1_3', false, 'origin/develop']
      ]
    )
    assert.deepEqual(
      plan.workspaces.map((w) => [w.id, w.repo, w.action]),
      [
        ['ws-1', 'back', 'skip'],
        ['ws-3', 'front', 'complete']
      ]
    )
  } finally {
    other.cleanup()
  }
})

/**
 * PROJ-1 in two repos, numbered across them: back has `_1` and `_2` (the focused main folder, on `_2`),
 * front has `_3` and `_4` (in workspace ws-3, on `_4`), unpushed, with a review fix on `_3` so `_4`
 * needs a restack.
 */
function twoRepos(names = { back: 'back', front: 'front' }) {
  f = makeFixture()
  const other = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  other.git('checkout', '-q', '-b', 'PROJ-1_3')
  other.commit('three')
  other.git('checkout', '-q', '-b', 'PROJ-1_4')
  other.commit('four')
  other.git('checkout', '-q', 'PROJ-1_3')
  other.commit('review-fix')
  other.git('checkout', '-q', 'develop')
  const wt = other.worktree('PROJ-1_4')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row(), row({ id: 'ws-3', path: wt, branch: 'PROJ-1_4' })], truncated: false },
      'project.list': {
        projects: [
          { id: 'p-back', name: names.back, kind: 'git', hostId: 'local', path: f.repo },
          { id: 'p-front', name: names.front, kind: 'git', hostId: 'local', path: other.repo }
        ],
        truncated: false
      }
    }
  })
  return { other, wt, host }
}

const branchesOf = (view: { kind: string; entries?: { branch: string }[] }) => (view.kind === 'stack' ? view.entries?.map((e) => e.branch) : view.kind)

test('one repo with no base is enough to refuse Close out, though the stack is yours in the other', async () => {
  const { other, host } = twoRepos()
  try {
    other.git('config', 'stacked-prs.base', 'devleop')
    const worker = await mountWorker(main, { host })
    const { view } = await worker.request('closeout.check', { key: 'PROJ-1' })
    await worker.deactivate()
    assert.match(view.kind === 'not-yours' ? view.message : view.kind, /^No base branch found on origin for front,/)
  } finally {
    other.cleanup()
  }
})

test('stack.get reads the named repo, says which it read and which repos have the key', async () => {
  const { other, host } = twoRepos()
  try {
    const worker = await mountWorker(main, { host })
    const focused = await worker.request('stack.get')
    const byDefault = await worker.request('stack.get', { key: 'PROJ-1' })
    const front = await worker.request('stack.get', { key: 'PROJ-1', repo: 'front' })
    const unknown = await worker.request('stack.get', { key: 'PROJ-1', repo: 'nowhere' })
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    assert.deepEqual(branchesOf(focused), ['PROJ-1_1', 'PROJ-1_2'])
    assert.deepEqual(focused.kind === 'stack' && [focused.repo, focused.repos], ['back', ['back', 'front']])
    assert.deepEqual(branchesOf(byDefault), ['PROJ-1_1', 'PROJ-1_2'], 'without a repo: the focused folder, as before')
    assert.deepEqual(byDefault.kind === 'stack' && [byDefault.repo, byDefault.repos], ['back', ['back', 'front']])
    assert.deepEqual(branchesOf(front), ['PROJ-1_3', 'PROJ-1_4'])
    assert.deepEqual(front.kind === 'stack' && [front.repo, front.repos, front.current], ['front', ['back', 'front'], 'PROJ-1_4'])
    assert.deepEqual(unknown, { kind: 'gone', key: 'PROJ-1' })
  } finally {
    other.cleanup()
  }
})

test('a repo name two repos share is refused, not guessed', async () => {
  const { other, host } = twoRepos({ back: 'shop', front: 'shop' })
  try {
    const worker = await mountWorker(main, { host })
    const prs = await worker.request('prs.get', { key: 'PROJ-1', repo: 'shop' })
    const restacked = await worker.request('stack.restack', { key: 'PROJ-1', repo: 'shop' })
    await worker.deactivate()
    assert.match(prs.kind === 'unavailable' ? (prs.message ?? '') : prs.kind, /Two repos are named shop/)
    assert.equal(restacked.kind, 'refused')
  } finally {
    other.cleanup()
  }
})

test("stacks.list breaks a stack in two repos down by repo; a branch merged and gone from origin isn't unpushed", async () => {
  const { other, host } = twoRepos()
  try {
    mergeOnOrigin(f, 'PROJ-1_1', 'develop')
    const worker = await mountWorker(main, { host })
    const { stacks } = await worker.request('stacks.list')
    await worker.deactivate()
    const listed = stacks.find((s) => s.key === 'PROJ-1')
    assert.deepEqual(listed?.repos, ['back', 'front'])
    assert.deepEqual(listed?.perRepo, [
      { repo: 'back', branches: 2, unpushed: 0, workspaces: 1 },
      { repo: 'front', branches: 2, unpushed: 2, workspaces: 1 }
    ])
  } finally {
    other.cleanup()
  }
})

test("stacks.status counts each repo's PRs; one repo that can't be read leaves the others' counts", async () => {
  const { other, host } = twoRepos()
  try {
    f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
    bitbucket = useBitbucket([pr(1, 'PROJ-1_1', 'develop', 'MERGED'), pr(2, 'PROJ-1_2', 'PROJ-1_1', 'OPEN')])
    const worker = await mountWorker(main, { host })
    const status = await worker.request('stacks.status', { key: 'PROJ-1' })
    await worker.deactivate()
    assert.deepEqual(status, {
      kind: 'unavailable',
      message: "front isn't on Bitbucket or GitHub.",
      reason: 'no-host',
      repos: [
        { repo: 'back', kind: 'ok', open: 1, merged: 1, declined: 0, none: 0, host: 'Bitbucket' },
        { repo: 'front', kind: 'unavailable', message: "front isn't on Bitbucket or GitHub.", reason: 'no-host' }
      ]
    })
  } finally {
    other.cleanup()
  }
})

test('Restack, Push and the clean check act in the named repo, whichever is focused', async () => {
  const { other, wt, host } = twoRepos()
  try {
    const frontTip = other.git('rev-parse', 'PROJ-1_4')
    writeFileSync(join(f.repo, 'scratch.txt'), 'uncommitted')
    const worker = await mountWorker(main, { host })
    assert.deepEqual(await worker.request('repo.clean', { key: 'PROJ-1' }), { clean: false }, 'the focused back repo is dirty')
    assert.deepEqual(await worker.request('repo.clean', { key: 'PROJ-1', repo: 'front' }), { clean: true })
    assert.deepEqual(await worker.request('stack.restack', { key: 'PROJ-1', repo: 'front' }), { kind: 'done', moved: ['PROJ-1_4'] })
    assert.deepEqual(await worker.request('stack.push', { key: 'PROJ-1', repo: 'front', anyway: true }), {
      pushed: ['PROJ-1_3', 'PROJ-1_4'],
      failed: []
    })
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    assert.notEqual(other.git('rev-parse', 'PROJ-1_4'), frontTip, "front's _4 moved onto its _3")
    assert.equal(other.git('rev-parse', 'refs/remotes/origin/PROJ-1_4'), other.git('rev-parse', 'PROJ-1_4'), 'and reached its origin')
    assert.equal(f.git('ls-remote', 'origin', 'refs/heads/PROJ-1_3'), '', "back's origin never got front's branches")
    assert.equal(other.git('-C', wt, 'branch', '--show-current'), 'PROJ-1_4')
  } finally {
    other.cleanup()
  }
})

test("closeout.plan isn't offered when a repo's PRs can't be read, and needs the key's branches", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const results = {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row()], truncated: false },
    'project.list': { projects: [], truncated: false }
  }
  const host = mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'], results })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('closeout.plan', { key: 'PROJ-1' }), { kind: 'not-offered', reason: 'prs-unavailable', repos: ['repo'] })
  f.git('checkout', '-q', 'develop')
  assert.deepEqual(
    await worker.request('closeout.plan', { key: 'PROJ-1' }),
    { kind: 'not-offered', reason: 'prs-unavailable', repos: ['repo'] },
    'the key names the stack, wherever HEAD is'
  )
  assert.deepEqual(await worker.request('closeout.plan', { key: 'NONE-1' }), { kind: 'no-stack' })
  await worker.deactivate()
})

test("pace.wait answers after the panel's pause, not before", async () => {
  const worker = await mountWorker(main, { host: mockHost({ capabilities: ['workspace:read', 'settings:own', 'storage:own'] }) })
  const start = Date.now()
  assert.equal(await worker.request('pace.wait', { ms: 80 }), null)
  const waited = Date.now() - start
  await worker.deactivate()
  assert.ok(waited >= 75, `waited ${waited} ms`)
})

test('closeout.check fetches each repo first; a repo that fails to fetch is reported and still planned', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const merged = f.git('rev-parse', 'PROJ-1_1')
  f.git('checkout', '-q', 'develop')
  f.git('checkout', '-q', '-b', 'PROJ-1_2')
  // A path that still reads as a Bitbucket remote, but can't be fetched.
  f.git('remote', 'set-url', 'origin', '/nowhere/bitbucket.org/team/back.git')
  bitbucket = useBitbucket([pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, merged), pr(2, 'PROJ-1_2', 'develop', 'DECLINED')])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings: { orcaCli: true },
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false },
      'project.list': { projects: [{ id: 'p', name: 'back', kind: 'git', hostId: 'local', path: f.repo }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  const check = await worker.request('closeout.check', { key: 'PROJ-1' })
  const posted = worker.posts.filter((p) => p.event === 'closeout.progress').map((p) => p.payload as CheckStep)
  await worker.deactivate()
  assert.deepEqual(
    check.steps.map((s) => [s.label, s.state]),
    [
      ['Find repos with PROJ-1', 'done'],
      ['Fetch back', 'failed'],
      ['Read PRs', 'done'],
      ["Find the stack's workspaces", 'done'],
      ['Check the orca CLI', 'done']
    ]
  )
  assert.equal(check.cli, true)
  assert.match(check.steps[1].message ?? '', /Planned as of its last fetch/)
  assert.deepEqual(
    posted.filter((s) => s.id === 'fetch:back').map((s) => s.state),
    ['waiting', 'running', 'failed'],
    'each step is posted as it changes'
  )
  assert.equal(check.view.kind, 'plan')
  if (check.view.kind !== 'plan') return
  assert.deepEqual(
    check.view.branches.map((b) => [b.branch, b.local.action]),
    [
      ['PROJ-1_1', 'delete'],
      ['PROJ-1_2', 'opt-in']
    ],
    'declined, checked out in a clean main folder: moved off, then deleted only if ticked'
  )
})

/** Puts a stand-in `orca` first on PATH that records each call's args in the returned file, prints `stdout` and exits with `code`. */
function fakeOrcaOnPath(stdout = '{"ok":true}', code = 0): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stacked-prs-orca-')))
  const calls = join(dir, 'calls.jsonl')
  writeFileSync(
    join(dir, 'orca'),
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n')\nprocess.stdout.write(${JSON.stringify(stdout)})\nprocess.exit(${code})\n`
  )
  chmodSync(join(dir, 'orca'), 0o755)
  process.env.PATH = `${dir}:${savedPath}`
  return calls
}

test('closeout.complete marks a workspace on the stack Completed through the orca CLI, and refuses any other path', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const calls = fakeOrcaOnPath()
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings: { orcaCli: true },
    results: {
      'workspace.readContext': context,
      'workspace.list': {
        workspaces: [row(), row({ id: 'ws-3', path: '/wt/3', branch: 'PROJ-1_3' }), row({ id: 'ws-x', path: '/wt/x', branch: 'OTHER-1_1' })],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('closeout.complete', { key: 'PROJ-1', path: '/wt/3' }), { ok: true })
  assert.deepEqual(await worker.request('closeout.complete', { key: 'PROJ-1', path: '/wt/x' }), { ok: false, message: 'No workspace on PROJ-1 at /wt/x.' })
  assert.deepEqual(await worker.request('closeout.complete', { key: 'PROJ-1', path: '/nowhere' }), { ok: false, message: 'No workspace on PROJ-1 at /nowhere.' })
  await worker.deactivate()
  assert.ok(existsSync(calls))
  const made = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(made, [['worktree', 'set', '--worktree', 'path:/wt/3', '--workspace-status', 'completed', '--json']], 'only the stack workspace reached the CLI')
})

test('closeout.delete re-checks each copy as Close out would before deleting it, and refuses what it would keep', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const tip1 = f.git('rev-parse', 'PROJ-1_1')
  const tip2 = f.git('rev-parse', 'PROJ-1_2')
  f.git('checkout', '-q', 'develop')
  // Bitbucket for reading PRs; pushes still go to the fixture's own origin.
  const bare = f.git('remote', 'get-url', 'origin')
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
  f.git('remote', 'set-url', '--push', 'origin', bare)
  bitbucket = useBitbucket([
    pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, tip1),
    pr(2, 'PROJ-1_2', 'PROJ-1_1', 'DECLINED', false, tip2),
    pr(3, 'PROJ-1_3', 'develop', 'MERGED'),
    pr(7, 'hotfix', 'PROJ-1_1', 'OPEN')
  ])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' })], truncated: false },
      'project.list': { projects: [{ id: 'p', name: 'back', kind: 'git', hostId: 'local', path: f.repo }], truncated: false }
    }
  })
  // Focused on develop: the key names the stack.
  const worker = await mountWorker(main, { host })
  const del = (branch: string, side: 'local' | 'origin', tip: string, optIn = false) =>
    worker.request('closeout.delete', { key: 'PROJ-1', repo: 'back', branch, side, tip, optIn })

  assert.deepEqual(await del('PROJ-1_1', 'local', tip1), { ok: true, restore: `git branch PROJ-1_1 ${tip1}` })
  assert.deepEqual(await del('PROJ-1_1', 'local', tip1), { ok: true, restore: null }, 'already gone: nothing to do')
  assert.deepEqual(await del('PROJ-1_1', 'origin', tip1), { ok: false, message: 'PR #7 still targets PROJ-1_1, so it was kept.' })
  assert.deepEqual(await del('PROJ-1_2', 'local', tip2), { ok: false, message: "PROJ-1_2's PR was declined; tick it to delete it." })
  assert.deepEqual(await del('PROJ-1_2', 'origin', tip1, true), { ok: false, message: 'PROJ-1_2 changed since the check, so it was kept; check again.' })
  assert.deepEqual(await del('PROJ-1_2', 'origin', tip2, true), { ok: true, restore: `git push origin ${tip2}:refs/heads/PROJ-1_2` })
  assert.deepEqual(await del('OTHER-1_1', 'local', tip1), { ok: false, message: "OTHER-1_1 isn't part of PROJ-1 in back." })
  await worker.deactivate()
  assert.ok(!f.git('ls-remote', bare, 'refs/heads/PROJ-1_2'), 'gone from origin')
  assert.ok(f.git('ls-remote', bare, 'refs/heads/PROJ-1_1'), 'kept on origin')
})

test('closeout.delete with anyway deletes a local copy kept for commits the PR did not merge, and nothing else', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const merged = f.git('rev-parse', 'PROJ-1_1')
  f.commit('after-the-merge')
  const tip = f.git('rev-parse', 'PROJ-1_1')
  f.git('checkout', '-q', 'develop')
  const bare = f.git('remote', 'get-url', 'origin')
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
  f.git('remote', 'set-url', '--push', 'origin', bare)
  bitbucket = useBitbucket([pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, merged)])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const del = (side: 'local' | 'origin', at: string, anyway?: boolean) =>
    worker.request('closeout.delete', { key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_1', side, tip: at, optIn: false, anyway })

  assert.deepEqual(await del('local', tip), { ok: false, message: 'PROJ-1_1 is kept (not-in-pr); check again.' }, 'not without anyway')
  assert.deepEqual(await del('origin', merged, true), { ok: true, restore: `git push origin ${merged}:refs/heads/PROJ-1_1` }, "origin's copy is in the PR: deleted as usual")
  assert.deepEqual(await del('local', merged, true), { ok: false, message: 'PROJ-1_1 changed since the check, so it was kept; check again.' })
  assert.deepEqual(await del('local', tip, true), { ok: true, restore: `git branch PROJ-1_1 ${tip}` })
  await worker.deactivate()
  assert.equal(f.git('branch', '--list', 'PROJ-1_1'), '', 'gone locally')
})

test('closeout.delete never deletes an origin copy anyway', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const merged = f.git('rev-parse', 'PROJ-1_1')
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('pushed-after-the-merge'))
  const tip = f.git('rev-parse', 'origin/PROJ-1_1')
  f.git('checkout', '-q', 'develop')
  const bare = f.git('remote', 'get-url', 'origin')
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
  f.git('remote', 'set-url', '--push', 'origin', bare)
  bitbucket = useBitbucket([pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, merged)])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('closeout.delete', { key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_1', side: 'origin', tip, optIn: false, anyway: true })
  assert.deepEqual(result, { ok: false, message: 'PROJ-1_1 is kept (not-in-pr); check again.' })
  await worker.deactivate()
  assert.ok(f.git('ls-remote', bare, 'refs/heads/PROJ-1_1'), 'still on origin')
})

test('closeout.release moves a clean workspace and the main folder off their branches, refuses a dirty one, and frees the branch for delete', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  const tip = (ref: string) => f.git('rev-parse', ref)
  const [tip1, tip2] = [tip('PROJ-1_1'), tip('PROJ-1_2')]
  f.git('checkout', '-q', 'PROJ-1_1')
  const wt2 = f.worktree('PROJ-1_2')
  const wt3 = f.worktree('PROJ-1_3')
  writeFileSync(join(wt3, 'wip.txt'), 'x')
  const bare = f.git('remote', 'get-url', 'origin')
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
  f.git('remote', 'set-url', '--push', 'origin', bare)
  bitbucket = useBitbucket([
    pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, tip1),
    pr(2, 'PROJ-1_2', 'PROJ-1_1', 'MERGED', false, tip2),
    pr(3, 'PROJ-1_3', 'PROJ-1_2', 'MERGED', false, tip('PROJ-1_3'))
  ])
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'PROJ-1_1' },
      'workspace.list': {
        workspaces: [row({ branch: 'PROJ-1_1' }), row({ id: 'ws-2', path: wt2, branch: 'PROJ-1_2' }), row({ id: 'ws-3', path: wt3, branch: 'PROJ-1_3' })],
        truncated: false
      },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const release = (path: string) => worker.request('closeout.release', { key: 'PROJ-1', repo: 'back', path, how: 'detach' })

  assert.deepEqual(await release(wt2), { ok: true })
  assert.equal(f.git('-C', wt2, 'branch', '--show-current'), '', 'the workspace is detached')
  assert.equal(f.git('-C', wt2, 'rev-parse', 'HEAD'), tip('origin/develop'), "at origin's develop")
  assert.deepEqual(await release(f.repo), { ok: true })
  assert.equal(f.git('branch', '--show-current'), 'develop', 'the main folder is back on develop')
  assert.deepEqual(await release(wt3), { ok: false, message: `PROJ-1_3 stays checked out in ${wt3}: it has uncommitted changes.` })
  assert.equal(f.git('-C', wt3, 'branch', '--show-current'), 'PROJ-1_3')
  assert.deepEqual(await release(wt2), { ok: true }, 'already moved: nothing to do')

  const del = (branch: string, tip: string) => worker.request('closeout.delete', { key: 'PROJ-1', repo: 'back', branch, side: 'local', tip, optIn: false })
  assert.deepEqual(await del('PROJ-1_2', tip2), { ok: true, restore: `git branch PROJ-1_2 ${tip2}` }, 'released, so it can go')
  assert.deepEqual(await del('PROJ-1_1', tip1), { ok: true, restore: `git branch PROJ-1_1 ${tip1}` })
  await worker.deactivate()
})

test("closeout.release brings the main folder's default branch up to origin's when it can, and leaves one with its own commits", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'PROJ-1_1' },
      'workspace.list': { workspaces: [row({ branch: 'PROJ-1_1' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const release = async () => {
    const worker = await mountWorker(main, { host })
    const result = await worker.request('closeout.release', { key: 'PROJ-1', repo: 'back', path: f.repo, how: 'detach' })
    await worker.deactivate()
    return result
  }

  // A teammate landed work on origin's develop since this folder last had it checked out.
  changeOnOrigin(f, 'develop', () => f.commit('landed-elsewhere'))
  assert.notEqual(f.git('rev-parse', 'develop'), f.git('rev-parse', 'origin/develop'))
  assert.deepEqual(await release(), { ok: true })
  assert.equal(f.git('branch', '--show-current'), 'develop')
  assert.equal(f.git('rev-parse', 'develop'), f.git('rev-parse', 'origin/develop'), "fast-forwarded to origin's")

  // Local develop with a commit origin lacks: switched to as it is, nothing dropped.
  f.git('checkout', '-q', 'PROJ-1_1')
  f.git('checkout', '-q', 'develop')
  f.commit('local-only')
  const mine = f.git('rev-parse', 'develop')
  f.git('checkout', '-q', 'PROJ-1_1')
  changeOnOrigin(f, 'develop', () => f.commit('landed-again'))
  assert.deepEqual(await release(), { ok: true })
  assert.equal(f.git('branch', '--show-current'), 'develop')
  assert.equal(f.git('rev-parse', 'develop'), mine, 'left as it was')
})

/** Calls the stand-in `orca` got, one args list each. */
const callsIn = (file: string): string[][] =>
  existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []

test('closeout.release with remove removes a clean workspace through the orca CLI, and refuses the main folder and a dirty one before it runs', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'PROJ-1_1')
  const wt2 = f.worktree('PROJ-1_2')
  const wt3 = f.worktree('PROJ-1_3')
  writeFileSync(join(wt3, 'wip.txt'), 'x')
  const calls = fakeOrcaOnPath('{"ok":true,"result":{"removed":true}}')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings: { orcaCli: true },
    results: {
      'workspace.readContext': { ...context, branch: 'PROJ-1_1' },
      'workspace.list': {
        workspaces: [row({ branch: 'PROJ-1_1' }), row({ id: 'ws-2', path: wt2, branch: 'PROJ-1_2' }), row({ id: 'ws-3', path: wt3, branch: 'PROJ-1_3' })],
        truncated: false
      },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const remove = (path: string) => worker.request('closeout.release', { key: 'PROJ-1', repo: 'back', path, how: 'remove' })

  assert.deepEqual(await remove(wt2), { ok: true })
  assert.equal(f.git('-C', wt2, 'branch', '--show-current'), 'PROJ-1_2', 'git never switched it: Orca removes it with its branch still checked out')
  assert.deepEqual(await remove(f.repo), { ok: false, message: `${realpathSync(f.repo)} is the repo's main folder: it's switched back, never removed.` })
  assert.deepEqual(await remove(wt3), { ok: false, message: `PROJ-1_3 stays checked out in ${wt3}: it has uncommitted changes.` })
  await worker.deactivate()
  assert.deepEqual(callsIn(calls), [['worktree', 'rm', '--worktree', `path:${wt2}`, '--run-hooks', '--json']], 'only the clean workspace reached the CLI')
})

test("Close out's workspace steps refuse a stack that isn't yours, and Forget's one that is, before the CLI or git runs", async () => {
  f = makeFixture()
  makeStack(f, 'MINE-1', 1)
  f.git('checkout', '-q', '-b', 'DANA-1_1', 'develop')
  commitAs(DANA, 'd1')
  f.git('checkout', '-q', 'develop')
  const mine = f.worktree('MINE-1_1')
  const hers = f.worktree('DANA-1_1')
  const calls = fakeOrcaOnPath('{"ok":true,"result":{"removed":true}}')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings: { orcaCli: true },
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': {
        workspaces: [row({ branch: 'develop' }), row({ id: 'ws-2', path: mine, branch: 'MINE-1_1' }), row({ id: 'ws-3', path: hers, branch: 'DANA-1_1' })],
        truncated: false
      },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const release = (key: string, path: string, how: 'detach' | 'remove', mode?: 'forget') =>
    worker.request('closeout.release', { key, repo: 'back', path, how, ...(mode && { mode }) })
  const notYours = { ok: false, message: "DANA-1 is Dana Reyes's: none of its commits are yours, so closing it out is theirs to do." }
  const yours = { ok: false, message: "MINE-1 has your commits, so it's yours to close out, not forget." }

  assert.deepEqual(await worker.request('closeout.complete', { key: 'DANA-1', path: hers }), notYours)
  for (const how of ['detach', 'remove'] as const) {
    assert.deepEqual(await release('DANA-1', hers, how), notYours, how)
    assert.deepEqual(await release('MINE-1', mine, how, 'forget'), yours, how)
  }
  assert.ok(!existsSync(calls), 'nothing reached the CLI')
  assert.equal(f.git('-C', hers, 'branch', '--show-current'), 'DANA-1_1')
  assert.equal(f.git('-C', mine, 'branch', '--show-current'), 'MINE-1_1')

  assert.deepEqual(await release('DANA-1', hers, 'remove', 'forget'), { ok: true })
  assert.deepEqual(await release('DANA-1', hers, 'detach', 'forget'), { ok: true })
  assert.equal(f.git('-C', hers, 'branch', '--show-current'), '', 'Forget still moves hers')
  assert.deepEqual(await release('MINE-1', mine, 'detach'), { ok: true })
  assert.equal(f.git('-C', mine, 'branch', '--show-current'), '', 'and Close out yours')
  await worker.deactivate()
  assert.deepEqual(callsIn(calls), [['worktree', 'rm', '--worktree', `path:${hers}`, '--run-hooks', '--json']])
})

test("closeout.release with remove keeps the workspace when its archive script fails, and says why", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  f.git('checkout', '-q', 'develop')
  const wt2 = f.worktree('PROJ-1_2')
  const message = `Archive hook failed for worktree: ${wt2} — exited 7. Nothing was stopped, deleted or deregistered. db still attached`
  fakeOrcaOnPath(JSON.stringify({ ok: false, error: { code: 'worktree_archive_hook_failed', message } }), 1)
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    settings: { orcaCli: true },
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' }), row({ id: 'ws-2', path: wt2, branch: 'PROJ-1_2' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('closeout.release', { key: 'PROJ-1', repo: 'back', path: wt2, how: 'remove' }), { ok: false, message })
  await worker.deactivate()
  assert.equal(f.git('-C', wt2, 'branch', '--show-current'), 'PROJ-1_2', 'still on its branch, so Close out keeps the branch too')
})

test('with the orca CLI setting off, Close out marks nothing Completed and removes nothing, and never runs the CLI', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const merged = f.git('rev-parse', 'PROJ-1_1')
  f.git('push', '-q', 'origin', 'PROJ-1_2')
  const tip2 = f.git('rev-parse', 'PROJ-1_2')
  f.git('checkout', '-q', 'develop')
  const wt2 = f.worktree('PROJ-1_2')
  // Reads as Bitbucket, so the fake API answers for PRs; the git fetch fails and the plan stands.
  f.git('remote', 'set-url', 'origin', '/nowhere/bitbucket.org/team/back.git')
  bitbucket = useBitbucket([pr(1, 'PROJ-1_1', 'develop', 'MERGED', false, merged), pr(2, 'PROJ-1_2', 'develop', 'MERGED', false, tip2)])
  const calls = fakeOrcaOnPath()
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': { ...context, branch: 'develop' },
      'workspace.list': { workspaces: [row({ branch: 'develop' }), row({ id: 'ws-2', path: wt2, branch: 'PROJ-1_2' })], truncated: false },
      'project.list': project(f.repo)
    }
  })
  const worker = await mountWorker(main, { host })
  const check = await worker.request('closeout.check', { key: 'PROJ-1' })
  const forget = await worker.request('closeout.check', { key: 'PROJ-1', mode: 'forget' })
  const completed = await worker.request('closeout.complete', { key: 'PROJ-1', path: wt2 })
  const removed = await worker.request('closeout.release', { key: 'PROJ-1', repo: 'back', path: wt2, how: 'remove' })
  const detached = await worker.request('closeout.release', { key: 'PROJ-1', repo: 'back', path: wt2, how: 'detach' })
  await worker.deactivate()

  assert.equal(check.cli, false)
  assert.equal(forget.cli, false)
  assert.equal(check.steps.find((s) => s.id === 'cli'), undefined, 'no CLI step to check')
  assert.equal(check.view.kind, 'plan')
  if (check.view.kind !== 'plan') return
  assert.deepEqual(check.view.workspaces, [], 'nothing to mark Completed')
  assert.deepEqual(
    check.view.releases.map((r) => [r.branch, r.action]),
    [['PROJ-1_2', 'release']],
    'the workspace still moves off its branch'
  )
  const offMessage = 'Marking workspaces Completed and removing them is off. Turn it on in Settings, under Stacked PRs.'
  assert.deepEqual(completed, { ok: false, message: offMessage })
  assert.deepEqual(removed, { ok: false, message: offMessage })
  assert.deepEqual(detached, { ok: true })
  assert.equal(f.git('-C', wt2, 'branch', '--show-current'), '', 'detached')
  assert.equal(existsSync(calls), false, 'the CLI never ran')
})

test("the check says why a repo's PRs couldn't be read", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 1)
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [row()], truncated: false },
      'project.list': { projects: [{ id: 'p', name: 'back', kind: 'git', hostId: 'local', path: f.repo }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  const check = await worker.request('closeout.check', { key: 'PROJ-1' })
  await worker.deactivate()
  const prs = check.steps.find((s) => s.id === 'prs')
  assert.deepEqual([prs?.state, prs?.message], ['failed', "back isn't on Bitbucket or GitHub."])
  assert.equal(check.view.kind, 'not-offered')
})

test("a workspace whose folder was deleted reads as missing, not as a repo problem", async () => {
  f = makeFixture()
  const view = await stackFor({
    'workspace.readContext': context,
    'workspace.list': { workspaces: [row({ path: '/nowhere/gone' })], truncated: false }
  })
  assert.deepEqual(view, { kind: 'none', reason: 'missing' })
})

test("a workspace's mark changes with each branch switch, commit and push made outside the panel, and not by itself", async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  makeStack(f, 'PROJ-2', 1)
  f.git('switch', '-q', 'PROJ-1_2')
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own'],
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [row()], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  const mark = () => worker.request('git.mark', { workspaceId: 'ws-1' })
  const marks = [await mark()]
  assert.equal(await mark(), marks[0])
  const steps = [() => f.git('switch', '-q', 'PROJ-2_1'), () => f.commit('more'), () => f.git('push', '-q', '--force', 'origin', 'PROJ-2_1'), () => f.git('switch', '-q', 'develop')]
  for (const step of steps) {
    step()
    marks.push(await mark())
  }
  assert.equal(new Set(marks).size, 5)
  assert.equal(host.callsOf('workspace.list').length, 1, 'the workspaces are listed once, not at every look')
  await worker.deactivate()
})

test('halfway through a rebase there is no mark', async () => {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 2)
  const mark = () => gitMark(runGit, f.repo)
  assert.ok(await mark())
  f.git('switch', '-q', 'PROJ-1_1')
  writeFileSync(join(f.repo, 'same'), 'one')
  f.git('add', 'same')
  f.git('commit', '-q', '-m', 'one')
  f.git('switch', '-q', 'PROJ-1_2')
  writeFileSync(join(f.repo, 'same'), 'two')
  f.git('add', 'same')
  f.git('commit', '-q', '-m', 'two')
  assert.throws(() => f.git('rebase', 'PROJ-1_1'))
  assert.equal(await mark(), null)
  f.git('rebase', '--abort')
  assert.ok(await mark())
})
