// Which PR host a repo's origin is on, and whether it can be reached: Bitbucket once connected, GitHub
// through an installed gh. Worker only.
import { existsSync } from 'node:fs'
import { bitbucketHost, parseBitbucketRemote, type BitbucketAuth, type Fetch } from './bitbucket'
import { findGh, githubHost, parseGitHubRemote } from './github'
import type { NoHost, PrHost } from './pr-host'
import { runFile } from './run'
import type { Git } from './stack'

/** The PR host origin is on, ready to ask; or why there's none. `exists` finds gh and `fetcher` reaches Bitbucket, for tests. */
export async function prHost(
  git: Git,
  path: string,
  env: Record<string, string | undefined>,
  bitbucketAuth: BitbucketAuth | null,
  exists: (path: string) => boolean = existsSync,
  fetcher: Fetch = fetch
): Promise<PrHost | NoHost> {
  const origin = await git(path, ['remote', 'get-url', 'origin'])
  const url = origin.code === 0 ? origin.stdout : ''

  const bitbucket = parseBitbucketRemote(url)
  if (bitbucket) {
    return bitbucketAuth ? bitbucketHost(fetcher, bitbucketAuth, bitbucket) : { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' }
  }
  const github = parseGitHubRemote(url)
  if (github) {
    const bin = findGh(env, exists)
    return bin ? githubHost(runFile, bin, github) : { kind: 'unavailable', reason: 'cli-missing', host: 'GitHub' }
  }
  return { kind: 'unavailable', reason: 'no-host' }
}
