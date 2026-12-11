// Bitbucket PR state for a stack, read through the atlassian-toolkit's bitbucket.mjs (its config and
// token; this plugin keeps none). One `pr list --ci` call per stack; the only write is retargeting a PR.
// Behind pr-host.ts: this only translates the toolkit's JSON into its shapes.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { HostPr, PrCi, PrHost, PrState } from './pr-host'
import type { Runner } from './run'

/** `git@ssh.bitbucket.org:ws/repo.git` (and ssh://, https:// forms) → { workspace, repo }; null when not Bitbucket. */
export function parseBitbucketRemote(url: string): { workspace: string; repo: string } | null {
  const match = /bitbucket\.org[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return match ? { workspace: match[1], repo: match[2] } : null
}

/** Where pr-and-notify finds the toolkit: `$ATLASSIAN_BIN_DIR`, else the installed skill. */
export function findToolkit(env: Record<string, string | undefined>, home: string): string | null {
  const dir = env.ATLASSIAN_BIN_DIR || join(home, '.claude', 'skills', 'atlassian-toolkit', 'bin')
  const bin = join(dir, 'bitbucket.mjs')
  return existsSync(bin) ? bin : null
}

type Remote = { workspace: string; repo: string }

const NOT_JSON = "bitbucket.mjs didn't print the JSON expected."

/** The Bitbucket host for one repo, through the toolkit's `bitbucket.mjs`. */
export function bitbucketHost(run: Runner, bin: string, { workspace, repo }: Remote): PrHost {
  /** One toolkit call's JSON, or why there's none: its stderr, or output that isn't JSON. */
  const call = async (args: string[]): Promise<{ ok: true; json: unknown } | { ok: false; message: string }> => {
    const result = await run(bin, args)
    if (result.code !== 0) return { ok: false, message: result.stderr || `bitbucket.mjs exited ${result.code}` }
    try {
      return { ok: true, json: JSON.parse(result.stdout) }
    } catch {
      return { ok: false, message: NOT_JSON }
    }
  }
  const where = ['--repo', repo, '--workspace', workspace]

  return {
    name: 'Bitbucket',

    async list(key) {
      // `~` is "contains", so other keys' branches can come back; byBranch drops them. With a query the
      // toolkit's --state is ignored, so the states are in the query itself.
      const query = `source.branch.name ~ "${key}_" AND (state = "OPEN" OR state = "MERGED" OR state = "DECLINED")`
      const listed = await call(['pr', 'list', ...where, '--query', query, '--limit', '100', '--ci', '--json'])
      if (!listed.ok) return listed
      if (!Array.isArray(listed.json)) return { ok: false, message: NOT_JSON }
      // Newest first from the toolkit (`sort=-updated_on`).
      const prs = (listed.json as Array<Record<string, unknown>>).map(
        (pr): HostPr => ({
          id: Number(pr.id),
          url: String(pr.url ?? ''),
          title: String(pr.title ?? ''),
          state: readState(pr.state),
          draft: pr.draft === true,
          destination: String(pr.destinationBranch ?? ''),
          sourceCommit: typeof pr.sourceCommit === 'string' && pr.sourceCommit ? pr.sourceCommit : null,
          ci: readCi(pr.ci),
          host: 'Bitbucket',
          source: String(pr.sourceBranch ?? '')
        })
      )
      return { ok: true, prs }
    },

    async openInto(branch) {
      const listed = await call(['pr', 'list', ...where, '--dest', branch, '--state', 'OPEN', '--json'])
      if (!listed.ok) return listed
      if (!Array.isArray(listed.json)) return { ok: false, message: NOT_JSON }
      const prs = listed.json as Array<{ id?: unknown; destinationBranch?: unknown }>
      return { ok: true, ids: prs.filter((pr) => pr.destinationBranch === branch).map((pr) => Number(pr.id)) }
    },

    async retarget(id, destination) {
      // The id goes right after `edit`: the toolkit reads any word after a --flag as that flag's value.
      // `pr edit` keeps the reviewers and the text.
      const edited = await call(['pr', 'edit', String(id), ...where, '--dest', destination, '--json'])
      if (!edited.ok) return edited
      if (!edited.json || typeof edited.json !== 'object' || Array.isArray(edited.json)) return { ok: false, message: NOT_JSON }
      const { destinationBranch } = edited.json as { destinationBranch?: unknown }
      return { ok: true, destination: String(destinationBranch ?? destination) }
    }
  }
}

/** Bitbucket's states; SUPERSEDED (never queried) counts as declined. */
const readState = (state: unknown): PrState => (state === 'OPEN' || state === 'MERGED' ? state : 'DECLINED')

function readCi(ci: unknown): PrCi | null {
  if (!ci || typeof ci !== 'object') return null
  const { rollup, statuses } = ci as { rollup: PrCi['rollup']; statuses?: Array<{ state?: string; url?: string | null }> }
  const checks = statuses ?? []
  const failing = checks.find((c) => c.state === 'FAILED' || c.state === 'STOPPED')
  const running = checks.find((c) => c.state === 'INPROGRESS')
  const shown = failing ?? running ?? checks[0]
  return { rollup, url: shown?.url ?? null }
}
