// The GitHub host through a fake `gh` (see testing/fake-gh.ts). Never the real gh: the adapter gets
// the fake's path directly, and findGh is tested with a stand-in `exists`.
import { afterEach, assert, test } from 'orca/testing'
import { findGh, githubHost, parseGitHubRemote } from './github'
import { runFile } from './run'
import { ghPr, makeFakeGh, type FakeGh } from './testing/fake-gh'

let gh: FakeGh | null = null
afterEach(() => gh?.cleanup())

/** A GitHub host over a fake gh that lists `prs`. */
function host(prs: unknown[], options?: Parameters<typeof makeFakeGh>[1]) {
  gh?.cleanup()
  gh = makeFakeGh(prs, options)
  return githubHost(runFile, gh.bin, { owner: 'me', repo: 'repo' })
}

const checkRun = (name: string, status: string, conclusion: string, startedAt = '2026-12-01T00:00:00Z') => ({
  __typename: 'CheckRun',
  name,
  workflowName: 'CI',
  status,
  conclusion,
  startedAt,
  detailsUrl: `https://ci/${name}/${startedAt}`
})
const statusContext = (context: string, state: string) => ({ __typename: 'StatusContext', context, state, targetUrl: `https://status/${context}` })

test('parses github.com remotes in scp, ssh and https forms; anything else is null', () => {
  for (const url of [
    'git@github.com:me/repo.git',
    'ssh://git@github.com/me/repo.git',
    'https://github.com/me/repo.git',
    'https://someone@github.com/me/repo',
    'https://github.com/me/repo/'
  ]) {
    assert.deepEqual(parseGitHubRemote(url), { owner: 'me', repo: 'repo' }, url)
  }
  for (const url of ['git@bitbucket.org:me/repo.git', 'git@github.example.com:me/repo.git', 'https://notgithub.com/me/repo', '/local/repo.git', '']) {
    assert.equal(parseGitHubRemote(url), null, url)
  }
})

test("finds gh on PATH, else Homebrew's or /usr/local's; null when none exists", () => {
  const at = (...paths: string[]) => (path: string) => paths.includes(path)
  assert.equal(findGh({ PATH: '/a:/b' }, at('/b/gh', '/opt/homebrew/bin/gh')), '/b/gh')
  assert.equal(findGh({ PATH: '/a' }, at('/opt/homebrew/bin/gh', '/usr/local/bin/gh')), '/opt/homebrew/bin/gh')
  assert.equal(findGh({}, at('/usr/local/bin/gh')), '/usr/local/bin/gh')
  assert.equal(findGh({ PATH: '/a' }, at()), null)
})

test("one call lists the key's PRs in every state, newest first, as GitHub PRs", async () => {
  const github = host([
    ghPr(11, 'PROJ-1_1', 'main', 'MERGED', { updatedAt: '2026-12-01T00:00:00Z' }),
    ghPr(12, 'PROJ-1_2', 'PROJ-1_1', 'OPEN', { isDraft: true, updatedAt: '2026-12-03T00:00:00Z' }),
    ghPr(10, 'PROJ-1_2', 'main', 'CLOSED', { updatedAt: '2026-12-02T00:00:00Z' })
  ])
  assert.equal(github.name, 'GitHub')
  const result = await github.list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  assert.deepEqual(
    result.prs.map((p) => [p.id, p.state]),
    [
      [12, 'OPEN'],
      [10, 'DECLINED'],
      [11, 'MERGED']
    ],
    'newest updated first; CLOSED reads as DECLINED'
  )
  assert.deepEqual(result.prs[0], {
    id: 12,
    url: 'https://github.com/me/repo/pull/12',
    title: 'PR 12',
    state: 'OPEN',
    draft: true,
    destination: 'PROJ-1_1',
    sourceCommit: `${'0'.repeat(38)}12`,
    ci: { rollup: 'NONE', url: null },
    host: 'GitHub',
    source: 'PROJ-1_2'
  })
  assert.equal(result.prs[1].ci, null, 'no CI on a PR that is not open')

  const args = gh?.args() ?? []
  assert.deepEqual(args.slice(0, 2), ['pr', 'list'])
  assert.equal(args[args.indexOf('-R') + 1], 'me/repo')
  assert.equal(args[args.indexOf('--state') + 1], 'all')
  assert.equal(args[args.indexOf('--search') + 1], 'head:PROJ-1_')
  assert.equal(args[args.indexOf('--limit') + 1], '100')
  assert.deepEqual(args[args.indexOf('--json') + 1].split(',').sort(), [
    'baseRefName',
    'headRefName',
    'headRefOid',
    'isDraft',
    'number',
    'state',
    'statusCheckRollup',
    'title',
    'updatedAt',
    'url'
  ])
})

test("each open PR's CI is a rollup of its latest checks, and the check to open: failing, else running, else the first", async () => {
  const open = (number: number, rollup: unknown[]) => ghPr(number, `PROJ-1_${number}`, 'main', 'OPEN', { statusCheckRollup: rollup })
  const result = await host([
    open(1, [checkRun('lint', 'COMPLETED', 'SUCCESS'), checkRun('build', 'COMPLETED', 'FAILURE')]),
    open(2, [checkRun('lint', 'COMPLETED', 'SUCCESS'), checkRun('build', 'COMPLETED', 'CANCELLED')]),
    open(3, [checkRun('lint', 'COMPLETED', 'SUCCESS'), checkRun('build', 'IN_PROGRESS', '')]),
    open(4, [checkRun('lint', 'COMPLETED', 'SUCCESS'), statusContext('deploy', 'PENDING')]),
    open(5, [checkRun('lint', 'COMPLETED', 'SUCCESS'), checkRun('docs', 'COMPLETED', 'SKIPPED'), statusContext('deploy', 'SUCCESS')]),
    open(6, [statusContext('deploy', 'ERROR')]),
    open(7, []),
    // A re-run: the newer passing run of `build` replaces the older failure.
    open(8, [checkRun('build', 'COMPLETED', 'FAILURE', '2026-12-01T00:00:00Z'), checkRun('build', 'COMPLETED', 'SUCCESS', '2026-12-02T00:00:00Z')])
  ]).list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  const ci = (n: number) => result.prs.find((p) => p.id === n)?.ci
  assert.deepEqual(ci(1), { rollup: 'FAILED', url: 'https://ci/build/2026-12-01T00:00:00Z' })
  assert.deepEqual(ci(2), { rollup: 'FAILED', url: 'https://ci/build/2026-12-01T00:00:00Z' }, 'cancelled counts as failed')
  assert.deepEqual(ci(3), { rollup: 'INPROGRESS', url: 'https://ci/build/2026-12-01T00:00:00Z' })
  assert.deepEqual(ci(4), { rollup: 'INPROGRESS', url: 'https://status/deploy' })
  assert.deepEqual(ci(5), { rollup: 'SUCCESSFUL', url: 'https://ci/lint/2026-12-01T00:00:00Z' }, 'skipped passes')
  assert.deepEqual(ci(6), { rollup: 'FAILED', url: 'https://status/deploy' })
  assert.deepEqual(ci(7), { rollup: 'NONE', url: null })
  assert.deepEqual(ci(8), { rollup: 'SUCCESSFUL', url: 'https://ci/build/2026-12-02T00:00:00Z' })
})

test('a gh that needs logging in says to run gh auth login; another failure gives its stderr', async () => {
  const loggedOut = host([], { exitCode: 4 })
  const message = "gh isn't logged in: run gh auth login."
  assert.deepEqual(await loggedOut.list('PROJ-1'), { ok: false, message })
  assert.deepEqual(await loggedOut.openInto('PROJ-1_2'), { ok: false, message })
  assert.deepEqual(await loggedOut.retarget(5, 'PROJ-1_2'), { ok: false, message })
  assert.deepEqual(await host([], { exitCode: 1 }).list('PROJ-1'), { ok: false, message: 'boom' })
})

test("output that isn't the JSON expected is a failure, not a thrown request", async () => {
  for (const stdout of ['not json', '{"unexpected": true}']) {
    const github = host([], { stdout })
    const failed = { ok: false, message: "gh didn't print the JSON expected." }
    assert.deepEqual(await github.list('PROJ-1'), failed, stdout)
    assert.deepEqual(await github.openInto('PROJ-1_2'), failed, stdout)
  }
})

test('finds the open PRs into a branch, ignoring other bases', async () => {
  const result = await host([
    ghPr(41, 'PROJ-1_3', 'PROJ-1_2'),
    ghPr(40, 'PROJ-1_2b', 'PROJ-1_2', 'MERGED'),
    ghPr(39, 'X-1', 'main')
  ]).openInto('PROJ-1_2')
  assert.deepEqual(result, { ok: true, ids: [41] })
  assert.deepEqual(gh?.args(), ['pr', 'list', '-R', 'me/repo', '--base', 'PROJ-1_2', '--state', 'open', '--json', 'number,baseRefName'])
})

test('retarget changes the PR base through gh pr edit', async () => {
  const result = await host([ghPr(54, 'PROJ-1_3', 'main')]).retarget(54, 'PROJ-1_2')
  assert.deepEqual(result, { ok: true, destination: 'PROJ-1_2' })
  assert.deepEqual(gh?.args(), ['pr', 'edit', '54', '-R', 'me/repo', '--base', 'PROJ-1_2'])
  assert.deepEqual(await host([]).retarget(54, 'PROJ-1_2'), { ok: false, message: 'GraphQL: Could not resolve to a PullRequest' })
})
