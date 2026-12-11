// Bitbucket PR state for a stack, from Bitbucket Cloud's REST API with the email and API token the person
// connected. One list query per stack, plus each open PR's CI; the only write is retargeting a PR.
// Behind pr-host.ts: this only translates Bitbucket's JSON into its shapes.
import type { HostPr, PrCi, PrHost, PrState } from './pr-host'

export type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>

/** What Connect Bitbucket saves: the Atlassian account email and a scoped Bitbucket API token. */
export type BitbucketAuth = { email: string; token: string }

const API = 'https://api.bitbucket.org/2.0'

/** At most this many of a key's PRs are read: far past any stack. */
const LIST_LIMIT = 100

/** `git@ssh.bitbucket.org:ws/repo.git` (and ssh://, https:// forms) → { workspace, repo }; null when not Bitbucket. */
export function parseBitbucketRemote(url: string): { workspace: string; repo: string } | null {
  const match = /bitbucket\.org[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return match ? { workspace: match[1], repo: match[2] } : null
}

/** The saved credentials, or null when there are none or they aren't an email and a token. */
export function readBitbucketAuth(saved: string | null): BitbucketAuth | null {
  if (!saved) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(saved)
  } catch {
    return null
  }
  const { email, token } = (parsed ?? {}) as { email?: unknown; token?: unknown }
  if (typeof email !== 'string' || typeof token !== 'string' || !email || !token) return null
  return { email, token }
}

type Remote = { workspace: string; repo: string }
/** `rejected`: Bitbucket answered 401, so the saved token no longer works. */
type Failed = { ok: false; message: string; rejected?: true }
type Called = { ok: true; json: unknown } | Failed

type RawPr = {
  id?: number
  title?: string
  description?: string
  state?: string
  draft?: boolean
  links?: { html?: { href?: string } }
  source?: { branch?: { name?: string }; commit?: { hash?: string } | null }
  destination?: { branch?: { name?: string } }
  reviewers?: { uuid?: string }[]
}
type RawStatus = { state?: string; url?: string }
type Page<T> = { values?: T[]; next?: string }

const NOT_JSON = "Bitbucket's answer wasn't the JSON expected."

const authHeaders = (auth: BitbucketAuth) => ({ Authorization: `Basic ${btoa(`${auth.email}:${auth.token}`)}`, Accept: 'application/json' })

const unreachable = (error: unknown) => `Couldn't reach Bitbucket: ${error instanceof Error ? error.message : String(error)}.`

/** Whether Bitbucket takes this email and token: Connect's check before it saves them. */
export async function checkBitbucket(fetcher: Fetch, auth: BitbucketAuth): Promise<{ ok: true } | Failed> {
  let response: Response
  try {
    response = await fetcher(`${API}/user`, { headers: authHeaders(auth) })
  } catch (error) {
    return { ok: false, message: unreachable(error) }
  }
  if (response.ok) return { ok: true }
  if (response.status === 401) return { ok: false, rejected: true, message: 'Bitbucket rejected that email and token. Check the email is your Atlassian one, or create a new token.' }
  return { ok: false, message: refusal(response.status, await response.text(), 'account for this token') }
}

/** The Bitbucket host for one repo. */
export function bitbucketHost(fetcher: Fetch, auth: BitbucketAuth, { workspace, repo }: Remote): PrHost {
  const headers = authHeaders(auth)
  const repoUrl = `${API}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}`

  /** One API call's JSON, or why there's none, in words that say what to do. */
  const call = async (url: string, init: RequestInit = {}): Promise<Called> => {
    let response: Response
    try {
      response = await fetcher(url, { ...init, headers: { ...headers, ...init.headers } })
    } catch (error) {
      return { ok: false, message: unreachable(error) }
    }
    const text = await response.text()
    if (!response.ok) return { ok: false, message: refusal(response.status, text, `${workspace}/${repo}`), ...(response.status === 401 && { rejected: true as const }) }
    try {
      return { ok: true, json: JSON.parse(text) }
    } catch {
      return { ok: false, message: NOT_JSON }
    }
  }

  /** Every value across the pages from `url`, following `next`, up to `limit`. */
  const collect = async <T,>(url: string, limit: number): Promise<{ ok: true; values: T[] } | Failed> => {
    const values: T[] = []
    let next: string | undefined = url
    while (next && values.length < limit) {
      const page = await call(next)
      if (!page.ok) return page
      const { values: more, next: after } = (page.json ?? {}) as Page<T>
      if (!Array.isArray(more)) return { ok: false, message: NOT_JSON }
      values.push(...more)
      next = after
    }
    return { ok: true, values: values.slice(0, limit) }
  }

  const pullRequests = (q: string) => `${repoUrl}/pullrequests?${new URLSearchParams({ q, sort: '-updated_on', pagelen: '50' })}`

  /** CI on an open PR's head commit; UNKNOWN when its statuses can't be read, so one PR can't fail the list. */
  const headCi = async (commit: string): Promise<PrCi> => {
    const statuses = await collect<RawStatus>(`${repoUrl}/commit/${encodeURIComponent(commit)}/statuses?pagelen=100`, Infinity)
    return statuses.ok ? readCi(statuses.values) : { rollup: 'UNKNOWN', url: null }
  }

  return {
    name: 'Bitbucket',

    async list(key) {
      // `~` is "contains", so other keys' branches can come back; byBranch drops them. Bitbucket ignores
      // the state parameter once there's a query, so the states are in the query itself.
      const listed = await collect<RawPr>(pullRequests(`source.branch.name ~ "${key}_" AND (state = "OPEN" OR state = "MERGED" OR state = "DECLINED")`), LIST_LIMIT)
      if (!listed.ok) return listed
      const prs = await Promise.all(
        listed.values.map(async (raw): Promise<HostPr> => {
          const pr = readPr(raw)
          // A merged or declined PR's last build is history.
          const ci = pr.state === 'OPEN' && pr.sourceCommit ? await headCi(pr.sourceCommit) : null
          return { ...pr, ci }
        })
      )
      return { ok: true, prs }
    },

    async openInto(branch) {
      const listed = await collect<RawPr>(pullRequests(`destination.branch.name = "${branch}" AND state = "OPEN"`), LIST_LIMIT)
      if (!listed.ok) return listed
      const into = listed.values.filter((raw) => raw.destination?.branch?.name === branch && raw.state === 'OPEN')
      return { ok: true, ids: into.map((raw) => Number(raw.id)) }
    },

    async retarget(id, destination) {
      // Bitbucket's PUT replaces the whole PR, so it carries the title, description and reviewers it has.
      const url = `${repoUrl}/pullrequests/${id}`
      const current = await call(url)
      if (!current.ok) return current
      const pr = (current.json ?? {}) as RawPr
      if (pr.state !== 'OPEN') return { ok: false, message: `PR #${id} is ${String(pr.state ?? 'not open').toLowerCase()}: only an open PR can be retargeted.` }
      const body = {
        title: pr.title ?? '',
        description: pr.description ?? '',
        reviewers: (pr.reviewers ?? []).map((r) => ({ uuid: r.uuid })),
        destination: { branch: { name: destination } }
      }
      const edited = await call(url, { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
      if (!edited.ok) return edited
      const moved = (edited.json ?? {}) as RawPr
      return { ok: true, destination: moved.destination?.branch?.name ?? destination }
    }
  }
}

function readPr(raw: RawPr): HostPr {
  return {
    id: Number(raw.id),
    url: raw.links?.html?.href ?? '',
    title: raw.title ?? '',
    state: readState(raw.state),
    draft: raw.draft === true,
    destination: raw.destination?.branch?.name ?? '',
    sourceCommit: raw.source?.commit?.hash || null,
    ci: null,
    host: 'Bitbucket',
    source: raw.source?.branch?.name ?? ''
  }
}

/** Bitbucket's states; SUPERSEDED (never queried) counts as declined. */
const readState = (state: unknown): PrState => (state === 'OPEN' || state === 'MERGED' ? state : 'DECLINED')

/**
 * The rollup over the head's statuses and the check worth opening: the failing one, else the running one,
 * else the first. STOPPED counts as failed: a cancelled build never went green.
 */
function readCi(statuses: RawStatus[]): PrCi {
  const failing = statuses.find((s) => s.state === 'FAILED' || s.state === 'STOPPED')
  const running = statuses.find((s) => s.state === 'INPROGRESS')
  const shown = failing ?? running ?? statuses[0]
  let rollup: PrCi['rollup'] = 'SUCCESSFUL'
  if (statuses.length === 0) rollup = 'NONE'
  else if (failing) rollup = 'FAILED'
  else if (running) rollup = 'INPROGRESS'
  return { rollup, url: shown?.url ?? null }
}

/** What a refused call means for the person, by HTTP status. */
function refusal(status: number, body: string, where: string): string {
  if (status === 401) return 'Bitbucket rejected the saved token. Connect Bitbucket again with a new one.'
  if (status === 403) return 'Bitbucket refused: the token is missing a scope. It needs read and write pull requests, read repositories and read account.'
  if (status === 404) return `Bitbucket has no ${where}, or the token can't see it.`
  if (status === 429) return 'Bitbucket is limiting requests. Try again in a minute.'
  let detail = ''
  try {
    detail = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? ''
  } catch {
    detail = ''
  }
  return `Bitbucket answered ${status}${detail ? `: ${detail}` : ''}.`
}
