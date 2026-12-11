// Which PR host a repo's origin is on, and whether it can be reached: gh installed, Bitbucket connected.
import { assert, test } from 'orca/testing'
import { prHost } from './hosts'
import type { Git } from './stack'

const auth = { email: 'jo@example.com', token: 'tok' }

/** A git whose origin is `url`, or that has no origin when `url` is null. */
const originAt =
  (url: string | null): Git =>
  async (_cwd, args) => {
    assert.deepEqual(args, ['remote', 'get-url', 'origin'])
    return url === null ? { code: 2, stdout: '', stderr: "error: No such remote 'origin'" } : { code: 0, stdout: url }
  }

test('picks Bitbucket for a bitbucket.org origin once Bitbucket is connected', async () => {
  const host = await prHost(originAt('git@bitbucket.org:ws/repo.git'), '/repo', {}, auth)
  assert.equal('name' in host && host.name, 'Bitbucket')
})

test('an origin on no known host, or none, has no host; a Bitbucket origin before connecting says so', async () => {
  for (const url of ['git@gitlab.com:me/repo.git', '/some/local/bare.git', null]) {
    assert.deepEqual(await prHost(originAt(url), '/repo', {}, auth), { kind: 'unavailable', reason: 'no-host' }, String(url))
  }
  assert.deepEqual(await prHost(originAt('git@bitbucket.org:ws/repo.git'), '/repo', {}, null), {
    kind: 'unavailable',
    reason: 'signed-out',
    host: 'Bitbucket'
  })
})

test('picks GitHub for a github.com origin, with the gh it found; without gh, says GitHub needs it', async () => {
  const github = await prHost(originAt('git@github.com:me/repo.git'), '/repo', { PATH: '/bin' }, null, (path) => path === '/bin/gh')
  assert.equal('name' in github && github.name, 'GitHub')
  assert.deepEqual(await prHost(originAt('https://github.com/me/repo'), '/repo', { PATH: '/bin' }, null, () => false), {
    kind: 'unavailable',
    reason: 'cli-missing',
    host: 'GitHub'
  })
})
