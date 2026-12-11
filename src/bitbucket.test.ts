// The Bitbucket host against a fake REST API (see testing/fake-bitbucket.ts). No network.
import { assert, test } from 'orca/testing'
import { bitbucketHost, checkBitbucket, parseBitbucketRemote, readBitbucketAuth } from './bitbucket'
import { ciStatus, makeFakeBitbucket, pr, type FakeBitbucket, type RawPr } from './testing/fake-bitbucket'

const remote = { workspace: 'ws', repo: 'repo' }
const auth = { email: 'jo@example.com', token: 'tok' }

/** A Bitbucket host over a fake API that serves `prs`. */
function host(prs: RawPr[], options?: Parameters<typeof makeFakeBitbucket>[1]): { bitbucket: ReturnType<typeof bitbucketHost>; fake: FakeBitbucket } {
  const fake = makeFakeBitbucket(prs, options)
  return { bitbucket: bitbucketHost(fake.fetch, auth, remote), fake }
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

test('reads saved credentials; anything but an email and a token is none', () => {
  assert.deepEqual(readBitbucketAuth(JSON.stringify(auth)), auth)
  for (const saved of [null, '', 'not json', '{}', JSON.stringify({ email: 'jo@example.com' }), JSON.stringify({ email: '', token: 'tok' })]) {
    assert.equal(readBitbucketAuth(saved), null, String(saved))
  }
})

test("one query lists the key's PRs in every state, newest first, each with its source branch", async () => {
  const { bitbucket, fake } = host([pr(12, 'PROJ-1_2', 'PROJ-1_1', 'OPEN', true), pr(11, 'PROJ-1_1', 'develop', 'MERGED'), pr(10, 'OTHER-1_1', 'develop')])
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

  const listed = fake.calls[0]
  assert.equal(listed.method, 'GET')
  assert.equal(listed.url.origin + listed.url.pathname, 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests')
  assert.equal(listed.url.searchParams.get('sort'), '-updated_on')
  const query = listed.url.searchParams.get('q') ?? ''
  assert.match(query, /source\.branch\.name ~ "PROJ-1_"/)
  for (const state of ['OPEN', 'MERGED', 'DECLINED']) assert.match(query, new RegExp(`state = "${state}"`))
  assert.equal(listed.auth, `Basic ${btoa('jo@example.com:tok')}`, 'the saved email and token, as Basic auth')
})

test('follows next across pages, up to 100 PRs', async () => {
  const many = Array.from({ length: 120 }, (_, i) => pr(200 - i, `PROJ-1_${i + 1}`, 'develop', 'MERGED'))
  const { bitbucket, fake } = host(many, { pageSize: 50 })
  const result = await bitbucket.list('PROJ-1')
  assert.equal(result.ok && result.prs.length, 100)
  assert.equal(fake.calls.length, 2, 'stops once it has 100')
})

test("an open PR's CI is its head commit's rollup and the check to open: the failing one, else the running one, else the first", async () => {
  const { bitbucket, fake } = host(
    [
      pr(31, 'PROJ-1_1', 'develop', 'OPEN', false, 'c1'),
      pr(32, 'PROJ-1_2', 'PROJ-1_1', 'OPEN', false, 'c2'),
      pr(33, 'PROJ-1_3', 'PROJ-1_2', 'OPEN', false, 'c3'),
      pr(34, 'PROJ-1_4', 'PROJ-1_3', 'OPEN', false, 'c4'),
      pr(35, 'PROJ-1_5', 'PROJ-1_4', 'OPEN', false, 'c5'),
      pr(36, 'PROJ-1_6', 'PROJ-1_5', 'MERGED', false, 'c6')
    ],
    {
      statuses: {
        c1: [ciStatus('c1', 'SUCCESSFUL', 'lint'), ciStatus('c1', 'STOPPED', 'build')],
        c2: [ciStatus('c2', 'SUCCESSFUL', 'lint'), ciStatus('c2', 'INPROGRESS', 'build')],
        c3: [ciStatus('c3', 'SUCCESSFUL', 'lint')],
        c4: 500,
        c6: [ciStatus('c6', 'FAILED', 'old')]
      }
    }
  )
  const result = await bitbucket.list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  const ci = (branch: string) => result.prs.find((p) => p.source === branch)?.ci
  assert.deepEqual(ci('PROJ-1_1'), { rollup: 'FAILED', url: 'https://ci/build' })
  assert.deepEqual(ci('PROJ-1_2'), { rollup: 'INPROGRESS', url: 'https://ci/build' })
  assert.deepEqual(ci('PROJ-1_3'), { rollup: 'SUCCESSFUL', url: 'https://ci/lint' })
  assert.deepEqual(ci('PROJ-1_4'), { rollup: 'UNKNOWN', url: null }, "one PR's statuses failing doesn't fail the list")
  assert.deepEqual(ci('PROJ-1_5'), { rollup: 'NONE', url: null })
  assert.equal(ci('PROJ-1_6'), null, "a merged PR's CI is history: not read")
  assert.ok(!fake.calls.some((c) => c.url.pathname.includes('/commit/c6/')))
})

test("reads each PR's source commit, null when Bitbucket gives none", async () => {
  const result = await host([pr(31, 'PROJ-1_2', 'develop', 'MERGED', false, 'abc123def456'), pr(30, 'PROJ-1_1', 'develop', 'MERGED')]).bitbucket.list('PROJ-1')
  assert.ok(result.ok)
  if (!result.ok) return
  assert.deepEqual(
    result.prs.map((p) => p.sourceCommit),
    ['abc123def456', null]
  )
})

test('a refused or failed call is reported with what to do, not thrown', async () => {
  const cases: [number, RegExp][] = [
    [401, /^Bitbucket rejected the saved token\./],
    [403, /^Bitbucket refused: the token is missing a scope\./],
    [404, /^Bitbucket has no ws\/repo, or the token can't see it\./],
    [429, /^Bitbucket is limiting requests\. Try again in a minute\./],
    [500, /^Bitbucket answered 500: fake 500/]
  ]
  for (const [status, message] of cases) {
    const { bitbucket } = host([pr(54, 'PROJ-1_3', 'develop')], { status })
    for (const result of [await bitbucket.list('PROJ-1'), await bitbucket.openInto('PROJ-1_2'), await bitbucket.retarget(54, 'PROJ-1_2')]) {
      assert.equal(result.ok, false, String(status))
      assert.match(!result.ok ? result.message : '', message, String(status))
      assert.equal(!result.ok && result.rejected === true, status === 401, `only a 401 marks the token rejected (${status})`)
    }
  }
})

test("Bitbucket out of reach, or an answer that isn't JSON, is a failure, not a thrown request", async () => {
  const offline = bitbucketHost(async () => Promise.reject(new TypeError('fetch failed')), auth, remote)
  assert.deepEqual(await offline.list('PROJ-1'), { ok: false, message: "Couldn't reach Bitbucket: fetch failed." })
  const garbled = bitbucketHost(async () => new Response('<html>', { status: 200 }), auth, remote)
  assert.deepEqual(await garbled.openInto('PROJ-1_2'), { ok: false, message: "Bitbucket's answer wasn't the JSON expected." })
})

test('retarget moves the PR, keeping its title, description and reviewers, and returns the new destination', async () => {
  const { bitbucket, fake } = host([pr(54, 'PROJ-1_3', 'develop')])
  assert.deepEqual(await bitbucket.retarget(54, 'PROJ-1_2'), { ok: true, destination: 'PROJ-1_2' })
  const put = fake.calls.find((c) => c.method === 'PUT')
  assert.equal(put?.url.pathname, '/2.0/repositories/ws/repo/pullrequests/54')
  assert.deepEqual(put?.body, {
    title: 'PR 54',
    description: 'About 54',
    reviewers: [{ uuid: '{r-1}' }],
    destination: { branch: { name: 'PROJ-1_2' } }
  })
})

test("retarget refuses a PR that isn't open, without editing it", async () => {
  const { bitbucket, fake } = host([pr(54, 'PROJ-1_3', 'develop', 'MERGED')])
  assert.deepEqual(await bitbucket.retarget(54, 'PROJ-1_2'), { ok: false, message: 'PR #54 is merged: only an open PR can be retargeted.' })
  assert.ok(!fake.calls.some((c) => c.method === 'PUT'))
})

test('finds the open PRs into a branch, ignoring merged ones and other destinations', async () => {
  const { bitbucket, fake } = host([pr(41, 'PROJ-1_3', 'PROJ-1_2'), pr(40, 'PROJ-1_2b', 'PROJ-1_2', 'MERGED'), pr(39, 'X-1', 'develop')])
  assert.deepEqual(await bitbucket.openInto('PROJ-1_2'), { ok: true, ids: [41] })
  const query = fake.calls[0].url.searchParams.get('q') ?? ''
  assert.match(query, /destination\.branch\.name = "PROJ-1_2"/)
  assert.match(query, /state = "OPEN"/)
})

test('Connect checks an email and token against /user, in the same Basic auth the reads use', async () => {
  const fake = makeFakeBitbucket([])
  assert.deepEqual(await checkBitbucket(fake.fetch, auth), { ok: true })
  assert.equal(fake.calls[0]?.url.pathname, '/2.0/user')
  assert.equal(fake.calls[0]?.auth, `Basic ${btoa('jo@example.com:tok')}`)
})

test("Connect says why Bitbucket refused: a rejected token, a missing scope, or no answer", async () => {
  const refused = async (status: number) => checkBitbucket(makeFakeBitbucket([], { status }).fetch, auth)
  assert.deepEqual(await refused(401), {
    ok: false,
    rejected: true,
    message: 'Bitbucket rejected that email and token. Check the email is your Atlassian one, or create a new token.'
  })
  const scope = await refused(403)
  assert.match(scope.ok ? '' : scope.message, /^Bitbucket refused: the token is missing a scope\./)
  assert.deepEqual(await checkBitbucket(async () => Promise.reject(new TypeError('fetch failed')), auth), {
    ok: false,
    message: "Couldn't reach Bitbucket: fetch failed."
  })
})
