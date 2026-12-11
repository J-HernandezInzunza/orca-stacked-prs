// The Bitbucket host through a fake atlassian-toolkit bitbucket.mjs (see testing/fake-toolkit.ts). No network.
import { afterEach, assert, test } from 'orca/testing'
import { bitbucketHost, findToolkit, parseBitbucketRemote } from './bitbucket'
import { runNode } from './run'
import { makeFakeToolkit, pr, type FakeToolkit } from './testing/fake-toolkit'

let toolkit: FakeToolkit | null = null
afterEach(() => toolkit?.cleanup())

const remote = { workspace: 'ws', repo: 'repo' }

/** A Bitbucket host over a fake toolkit that lists `prs`. */
function host(prs: unknown[], options?: Parameters<typeof makeFakeToolkit>[1]) {
  toolkit = makeFakeToolkit(prs, options)
  return bitbucketHost(runNode, `${toolkit.binDir}/bitbucket.mjs`, remote)
}

test('parses Bitbucket remotes in ssh, scp and https forms; anything else is null', () => {
  for (const url of [
    'git@ssh.bitbucket.org:ws/repo.git',
    'git@bitbucket.org:ws/repo.git',
    'ssh://git@bitbucket.org/ws/repo.git',
    'https://someone@bitbucket.org/ws/repo.git',
    'https://bitbucket.org/ws/repo'
  ]) {
    assert.deepEqual(parseBitbucketRemote(url), remote, url)
  }
  assert.equal(parseBitbucketRemote('git@github.com:ws/repo.git'), null)
  assert.equal(parseBitbucketRemote(''), null)
})

test('finds the toolkit through ATLASSIAN_BIN_DIR, else the installed skill; null when missing', () => {
  toolkit = makeFakeToolkit([])
  assert.equal(findToolkit({ ATLASSIAN_BIN_DIR: toolkit.binDir }, '/nohome'), `${toolkit.binDir}/bitbucket.mjs`)
  assert.equal(findToolkit({}, '/nohome'), null)
})

test("one call lists the key's PRs in every state, newest first, each with its source branch", async () => {
  const bitbucket = host([pr(12, 'PROJ-1_2', 'PROJ-1_1', 'OPEN', true), pr(11, 'PROJ-1_1', 'develop', 'MERGED')])
  assert.equal(bitbucket.name, 'Bitbucket')
  const result = await bitbucket.list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  assert.deepEqual(result.prs[0], {
    id: 12,
    url: 'https://bitbucket.org/ws/repo/pull-requests/12',
    title: 'PR 12',
    state: 'OPEN',
    draft: true,
    destination: 'PROJ-1_1',
    sourceCommit: null,
    ci: null,
    host: 'Bitbucket',
    source: 'PROJ-1_2'
  })
  assert.deepEqual(
    result.prs.map((p) => p.id),
    [12, 11]
  )

  const args = toolkit?.args() ?? []
  assert.deepEqual(args.slice(0, 2), ['pr', 'list'])
  assert.equal(args[args.indexOf('--repo') + 1], 'repo')
  assert.equal(args[args.indexOf('--workspace') + 1], 'ws')
  assert.ok(args.includes('--json'))
  assert.ok(args.includes('--ci'))
  const query = args[args.indexOf('--query') + 1]
  assert.match(query, /source\.branch\.name ~ "PROJ-1_"/)
  for (const state of ['OPEN', 'MERGED', 'DECLINED']) assert.match(query, new RegExp(`state = "${state}"`))
})

test('a superseded PR reads as declined', async () => {
  const result = await host([pr(21, 'PROJ-1_1', 'develop', 'SUPERSEDED')]).list('PROJ-1')
  assert.equal(result.ok && result.prs[0]?.state, 'DECLINED')
})

test("each PR's CI is its rollup and the check to open: the failing one, else the running one, else the first", async () => {
  const check = (state: string, name: string) => ({ name, state, url: `https://ci/${name}` })
  const result = await host([
    { ...pr(31, 'PROJ-1_1', 'develop'), ci: { rollup: 'FAILED', statuses: [check('SUCCESSFUL', 'lint'), check('STOPPED', 'build')] } },
    { ...pr(32, 'PROJ-1_2', 'PROJ-1_1'), ci: { rollup: 'INPROGRESS', statuses: [check('SUCCESSFUL', 'lint'), check('INPROGRESS', 'build')] } },
    { ...pr(33, 'PROJ-1_3', 'PROJ-1_2'), ci: { rollup: 'SUCCESSFUL', statuses: [check('SUCCESSFUL', 'lint')] } },
    { ...pr(34, 'PROJ-1_4', 'PROJ-1_3'), ci: { rollup: 'UNKNOWN', statuses: [], error: 'HTTP 500' } },
    pr(35, 'PROJ-1_5', 'PROJ-1_4')
  ]).list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  const ci = (branch: string) => result.prs.find((p) => p.source === branch)?.ci
  assert.deepEqual(ci('PROJ-1_1'), { rollup: 'FAILED', url: 'https://ci/build' })
  assert.deepEqual(ci('PROJ-1_2'), { rollup: 'INPROGRESS', url: 'https://ci/build' })
  assert.deepEqual(ci('PROJ-1_3'), { rollup: 'SUCCESSFUL', url: 'https://ci/lint' })
  assert.deepEqual(ci('PROJ-1_4'), { rollup: 'UNKNOWN', url: null })
  assert.equal(ci('PROJ-1_5'), null, 'no ci from the toolkit (merged, or an older toolkit) → null')
})

test("reads each PR's source commit, null when the toolkit gives none", async () => {
  const result = await host([pr(31, 'PROJ-1_2', 'develop', 'MERGED', false, 'abc123def456'), pr(30, 'PROJ-1_1', 'develop', 'MERGED')]).list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  assert.deepEqual(
    result.prs.map((p) => p.sourceCommit),
    ['abc123def456', null]
  )
})

test('a toolkit failure is reported with its message, not thrown', async () => {
  const bitbucket = host([], { exitCode: 2 })
  assert.deepEqual(await bitbucket.list('PROJ-1'), { ok: false, message: '✗ boom' })
  assert.deepEqual(await bitbucket.openInto('PROJ-1_2'), { ok: false, message: '✗ boom' })
  assert.deepEqual(await bitbucket.retarget(54, 'PROJ-1_2'), { ok: false, message: '✗ boom' })
})

test("output that isn't JSON is a failure, not a thrown request", async () => {
  for (const stdout of ['not json', '{"unexpected": true}']) {
    const bitbucket = host([], { stdout })
    const failed = { ok: false, message: "bitbucket.mjs didn't print the JSON expected." }
    assert.deepEqual(await bitbucket.list('PROJ-1'), failed, stdout)
    assert.deepEqual(await bitbucket.openInto('PROJ-1_2'), failed, stdout)
    toolkit?.cleanup()
  }
  assert.deepEqual(await host([], { stdout: '[]' }).retarget(54, 'PROJ-1_2'), {
    ok: false,
    message: "bitbucket.mjs didn't print the JSON expected."
  })
})

test('retarget edits the PR destination through the toolkit and returns the updated destination', async () => {
  const result = await host([pr(54, 'PROJ-1_3', 'develop')]).retarget(54, 'PROJ-1_2')
  assert.deepEqual(result, { ok: true, destination: 'PROJ-1_2' })
  // The id goes right after `edit`: the toolkit reads any word after a --flag as that flag's value.
  assert.deepEqual(toolkit?.args(), ['pr', 'edit', '54', '--repo', 'repo', '--workspace', 'ws', '--dest', 'PROJ-1_2', '--json'])
})

test('finds the open PRs into a branch, ignoring merged ones and other destinations', async () => {
  const result = await host([pr(41, 'PROJ-1_3', 'PROJ-1_2'), pr(40, 'PROJ-1_2b', 'PROJ-1_2', 'MERGED'), pr(39, 'X-1', 'develop')]).openInto('PROJ-1_2')
  assert.deepEqual(result, { ok: true, ids: [41] })
  assert.deepEqual(toolkit?.args(), ['pr', 'list', '--repo', 'repo', '--workspace', 'ws', '--dest', 'PROJ-1_2', '--state', 'OPEN', '--json'])
})
