// Which PR host a repo's origin is on, and whether its CLI is there.
import { afterEach, assert, test } from 'orca/testing'
import { prHost } from './hosts'
import type { Git } from './stack'
import { makeFakeToolkit, type FakeToolkit } from './testing/fake-toolkit'

let toolkit: FakeToolkit | null = null
afterEach(() => toolkit?.cleanup())

/** A git whose origin is `url`, or that has no origin when `url` is null. */
const originAt =
  (url: string | null): Git =>
  async (_cwd, args) => {
    assert.deepEqual(args, ['remote', 'get-url', 'origin'])
    return url === null ? { code: 2, stdout: '', stderr: "error: No such remote 'origin'" } : { code: 0, stdout: url }
  }

test("picks Bitbucket for a bitbucket.org origin, with the toolkit it found", async () => {
  toolkit = makeFakeToolkit([])
  const host = await prHost(originAt('git@bitbucket.org:ws/repo.git'), '/repo', { ATLASSIAN_BIN_DIR: toolkit.binDir }, '/nohome')
  assert.equal('name' in host && host.name, 'Bitbucket')
})

test("an origin on no known host, or none, has no host; a Bitbucket origin without the toolkit names its host", async () => {
  for (const url of ['git@gitlab.com:me/repo.git', '/some/local/bare.git', null]) {
    assert.deepEqual(await prHost(originAt(url), '/repo', {}, '/nohome'), { kind: 'unavailable', reason: 'no-host' }, String(url))
  }
  assert.deepEqual(await prHost(originAt('git@bitbucket.org:ws/repo.git'), '/repo', {}, '/nohome'), {
    kind: 'unavailable',
    reason: 'cli-missing',
    host: 'Bitbucket'
  })
})

test('picks GitHub for a github.com origin, with the gh it found; without gh, says GitHub needs it', async () => {
  const github = await prHost(originAt('git@github.com:me/repo.git'), '/repo', { PATH: '/bin' }, '/nohome', (path) => path === '/bin/gh')
  assert.equal('name' in github && github.name, 'GitHub')
  assert.deepEqual(await prHost(originAt('https://github.com/me/repo'), '/repo', { PATH: '/bin' }, '/nohome', () => false), {
    kind: 'unavailable',
    reason: 'cli-missing',
    host: 'GitHub'
  })
})
