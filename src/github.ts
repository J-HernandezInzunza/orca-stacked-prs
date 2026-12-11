// GitHub PR state for a stack, read through the `gh` CLI the user is logged into (its auth; this plugin
// keeps none). One `gh pr list` call per stack; the only write is changing a PR's base.
// Behind pr-host.ts: this only translates gh's JSON into its shapes.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { HostPr, PrCi, PrHost } from './pr-host'
import type { Runner } from './run'

type Remote = { owner: string; repo: string }

/** `git@github.com:owner/repo.git` (and ssh://, https:// forms) → { owner, repo }; null when not on github.com. */
export function parseGitHubRemote(url: string): Remote | null {
  const match = /(?:^|[@/])github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return match ? { owner: match[1], repo: match[2] } : null
}

/** Where Homebrew and the installer put gh, for a worker whose PATH doesn't name it. */
const FALLBACKS = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh']

/** gh on PATH, else where it's usually installed; null when none exists. */
export function findGh(env: Record<string, string | undefined>, exists: (path: string) => boolean = existsSync): string | null {
  const onPath = (env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, 'gh'))
  return [...onPath, ...FALLBACKS].find((path) => exists(path)) ?? null
}

const NOT_JSON = "gh didn't print the JSON expected."
/** gh's exit code when it needs `gh auth login`. */
const NEEDS_AUTH = 4

const LIST_FIELDS = 'number,url,title,state,isDraft,headRefName,baseRefName,headRefOid,updatedAt,statusCheckRollup'

/** The GitHub host for one repo, through `gh`. */
export function githubHost(run: Runner, bin: string, { owner, repo }: Remote): PrHost {
  const where = ['-R', `${owner}/${repo}`]
  /** One gh call's stdout, or why there's none. */
  const call = async (args: string[]): Promise<{ ok: true; stdout: string } | { ok: false; message: string }> => {
    const result = await run(bin, args)
    if (result.code === NEEDS_AUTH) return { ok: false, message: "gh isn't logged in: run gh auth login." }
    if (result.code !== 0) return { ok: false, message: result.stderr || `gh exited ${result.code}` }
    return { ok: true, stdout: result.stdout }
  }
  /** One gh call's JSON list, or why there's none. */
  const list = async (args: string[]): Promise<{ ok: true; json: Array<Record<string, unknown>> } | { ok: false; message: string }> => {
    const called = await call(args)
    if (!called.ok) return called
    try {
      const json: unknown = JSON.parse(called.stdout)
      return Array.isArray(json) ? { ok: true, json } : { ok: false, message: NOT_JSON }
    } catch {
      return { ok: false, message: NOT_JSON }
    }
  }

  return {
    name: 'GitHub',

    async list(key) {
      // `head:` matches branch names starting with the text, so other keys can come back; byBranch drops them.
      const listed = await list(['pr', 'list', ...where, '--state', 'all', '--search', `head:${key}_`, '--limit', '100', '--json', LIST_FIELDS])
      if (!listed.ok) return listed
      const prs = listed.json
        .map((pr): HostPr & { updatedAt: string } => {
          const state = readState(pr.state)
          return {
            id: Number(pr.number),
            url: String(pr.url ?? ''),
            title: String(pr.title ?? ''),
            state,
            draft: pr.isDraft === true,
            destination: String(pr.baseRefName ?? ''),
            sourceCommit: typeof pr.headRefOid === 'string' && pr.headRefOid ? pr.headRefOid : null,
            // Like the toolkit, CI only for open PRs.
            ci: state === 'OPEN' ? readChecks(pr.statusCheckRollup) : null,
            host: 'GitHub',
            source: String(pr.headRefName ?? ''),
            updatedAt: String(pr.updatedAt ?? '')
          }
        })
        // Newest first, as byBranch expects (the toolkit's order on Bitbucket); gh's search order isn't that.
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(({ updatedAt, ...pr }) => pr)
      return { ok: true, prs }
    },

    async openInto(branch) {
      const listed = await list(['pr', 'list', ...where, '--base', branch, '--state', 'open', '--json', 'number,baseRefName'])
      if (!listed.ok) return listed
      return { ok: true, ids: listed.json.filter((pr) => pr.baseRefName === branch).map((pr) => Number(pr.number)) }
    },

    async retarget(id, destination) {
      // `gh pr edit` prints the PR's URL, not JSON; success is its exit code.
      const edited = await call(['pr', 'edit', String(id), ...where, '--base', destination])
      return edited.ok ? { ok: true, destination } : edited
    }
  }
}

/** GitHub's states; CLOSED is closed without merging. */
const readState = (state: unknown): HostPr['state'] => (state === 'OPEN' || state === 'MERGED' ? state : 'DECLINED')

type Check = { failed: boolean; running: boolean; url: string | null }

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE'])

/**
 * A PR's checks as one rollup: failed if any failed, else running if any runs, else passed; NONE with
 * none. Re-runs are dropped first (the latest start per workflow and name), as `gh pr checks` does.
 * Cancelled counts as failed, as Bitbucket's stopped does.
 */
function readChecks(rollup: unknown): PrCi {
  const latest = new Map<string, { startedAt: string; check: Check }>()
  for (const node of Array.isArray(rollup) ? (rollup as Array<Record<string, unknown>>) : []) {
    const isRun = node.__typename === 'CheckRun'
    const check: Check = isRun
      ? {
          failed: FAILED_CONCLUSIONS.has(String(node.conclusion)),
          running: node.status !== 'COMPLETED',
          url: typeof node.detailsUrl === 'string' ? node.detailsUrl : null
        }
      : {
          failed: node.state === 'FAILURE' || node.state === 'ERROR',
          running: node.state === 'PENDING' || node.state === 'EXPECTED',
          url: typeof node.targetUrl === 'string' ? node.targetUrl : null
        }
    const name = `${String(node.workflowName ?? '')}/${String(node.name ?? node.context ?? '')}`
    const startedAt = String(node.startedAt ?? '')
    const seen = latest.get(name)
    if (!seen || startedAt > seen.startedAt) latest.set(name, { startedAt, check })
  }
  const checks = [...latest.values()].map((l) => l.check)
  if (!checks.length) return { rollup: 'NONE', url: null }
  const failing = checks.find((c) => c.failed)
  const running = checks.find((c) => c.running)
  const rollupState = failing ? 'FAILED' : running ? 'INPROGRESS' : 'SUCCESSFUL'
  return { rollup: rollupState, url: (failing ?? running ?? checks[0]).url }
}
