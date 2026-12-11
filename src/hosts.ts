// Which PR host a repo's origin is on, with that host's CLI found. Worker only: hosts reach their CLIs
// through Node.
import { existsSync } from 'node:fs'
import { bitbucketHost, findToolkit, parseBitbucketRemote } from './bitbucket'
import { findGh, githubHost, parseGitHubRemote } from './github'
import type { NoHost, PrHost } from './pr-host'
import { runFile, runNode } from './run'
import type { Git } from './stack'

/** The PR host origin is on, with its CLI found; or why there's none. `exists` finds gh, for tests. */
export async function prHost(
  git: Git,
  path: string,
  env: Record<string, string | undefined>,
  home: string,
  exists: (path: string) => boolean = existsSync
): Promise<PrHost | NoHost> {
  const origin = await git(path, ['remote', 'get-url', 'origin'])
  const url = origin.code === 0 ? origin.stdout : ''

  const bitbucket = parseBitbucketRemote(url)
  if (bitbucket) {
    const bin = findToolkit(env, home)
    return bin ? bitbucketHost(runNode, bin, bitbucket) : { kind: 'unavailable', reason: 'cli-missing', host: 'Bitbucket' }
  }
  const github = parseGitHubRemote(url)
  if (github) {
    const bin = findGh(env, exists)
    return bin ? githubHost(runFile, bin, github) : { kind: 'unavailable', reason: 'cli-missing', host: 'GitHub' }
  }
  return { kind: 'unavailable', reason: 'no-host' }
}
