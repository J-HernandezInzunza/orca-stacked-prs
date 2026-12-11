// The PR model the rest of the plugin reads, whatever host the PRs come from, and the rules that pick a
// stack's PRs out of what a host lists. Each host's module (bitbucket.ts, github.ts) only translates its
// API or CLI into these shapes; hosts.ts picks the host. No Node imports: the panel reads this too.
import { parseStackBranch } from './names'

export type HostName = 'Bitbucket' | 'GitHub'

/** The hosts origin can be on, as a sentence names them. */
export const KNOWN_HOSTS = 'Bitbucket or GitHub'

/** What each host calls a PR closed without merging. */
export const DECLINED_WORD: Record<HostName, string> = { Bitbucket: 'declined', GitHub: 'closed' }

/** DECLINED is any PR closed without merging. */
export type PrState = 'OPEN' | 'MERGED' | 'DECLINED'

export type PrInfo = {
  id: number
  url: string
  title: string
  state: PrState
  draft: boolean
  destination: string
  /** The PR's head commit as the host has it (for a merged PR, what it merged); null when the host gives none. */
  sourceCommit: string | null
  /** CI on the PR's head, open PRs only; null otherwise, or when the host gives none. */
  ci?: PrCi | null
  /** Where the PR lives, which picks its words and its link's tooltip. */
  host: HostName
}

/** The rollup and the check worth opening: the failing one, else the running one, else the first. */
export type PrCi = { rollup: 'SUCCESSFUL' | 'INPROGRESS' | 'FAILED' | 'NONE' | 'UNKNOWN'; url: string | null }

/** A PR as a host lists it: PrInfo plus its source branch. */
export type HostPr = PrInfo & { source: string }

/** `rejected`: the host refused the saved credentials, so the person has to connect again. */
type Failed = { ok: false; message: string; rejected?: true }

/** One repo's PR host, bound to its origin and what reaches it: Bitbucket's API, or the logged-in gh. */
export type PrHost = {
  name: HostName
  /** PRs whose source branch starts with `<key>_`, every state, newest first. May include other keys' branches. */
  list(key: string): Promise<{ ok: true; prs: HostPr[] } | Failed>
  /** Ids of the open PRs whose destination is `branch`. */
  openInto(branch: string): Promise<{ ok: true; ids: number[] } | Failed>
  /** Points open PR `id` at `destination`, keeping everything else. */
  retarget(id: number, destination: string): Promise<{ ok: true; destination: string } | Failed>
}

/** Why a repo has no host to ask: origin isn't on one it knows, gh isn't installed, or Bitbucket isn't connected. */
export type NoHost =
  | { kind: 'unavailable'; reason: 'no-host' }
  | { kind: 'unavailable'; reason: 'cli-missing'; host: 'GitHub' }
  | { kind: 'unavailable'; reason: 'signed-out'; host: 'Bitbucket' }

/**
 * `rejected`: the host refused the saved credentials. `noKeyStore`, when signed out: Orca has no key store
 * to keep credentials in, so connecting can't work.
 */
export type StackPrs =
  | { kind: 'ok'; byBranch: Record<string, PrInfo>; host?: HostName }
  | {
      kind: 'unavailable'
      reason: 'no-host' | 'cli-missing' | 'signed-out' | 'rejected' | 'failed'
      host?: HostName
      message?: string
      noKeyStore?: true
    }

/** The key's PRs by branch, from one list call. */
export async function readStackPrs(host: PrHost, key: string): Promise<StackPrs> {
  const listed = await host.list(key)
  if (!listed.ok) return { kind: 'unavailable', reason: listed.rejected ? 'rejected' : 'failed', host: host.name, message: listed.message }
  return { kind: 'ok', host: host.name, byBranch: byBranch(key, listed.prs) }
}

const STATE_RANK: Record<PrState, number> = { OPEN: 0, MERGED: 1, DECLINED: 2 }

/** The PR for each of the key's `<key>_<n>` branches, from a host's list (newest first): the first per branch, unless a later one ranks higher. */
export function byBranch(key: string, prs: HostPr[]): Record<string, PrInfo> {
  const result: Record<string, PrInfo> = {}
  for (const { source, ...info } of prs) {
    if (parseStackBranch(source)?.key !== key) continue
    const kept = result[source]
    if (!kept || STATE_RANK[info.state] < STATE_RANK[kept.state]) result[source] = info
  }
  return result
}
