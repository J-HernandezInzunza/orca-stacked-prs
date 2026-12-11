// A stand-in for Bitbucket Cloud's REST API, as a `fetch`. It serves `prs` (raw API shapes, see `pr`) for
// the pull request list, one PR, its edit, and commit statuses, and records every call. `status` makes
// every call answer that HTTP status; `pageSize` splits lists into pages linked by `next`.
import type { Fetch } from '../bitbucket'

export type RawPr = {
  id: number
  title: string
  description: string
  state: string
  draft: boolean
  links: { html: { href: string } }
  source: { branch: { name: string }; commit: { hash: string } | null }
  destination: { branch: { name: string } }
  reviewers: { uuid: string }[]
}

export type RawStatus = { key: string; name: string; state: string; url: string; commit: { hash: string } }

export type FakeCall = { method: string; url: URL; body: unknown; auth: string | null }

export type FakeBitbucket = { fetch: Fetch; calls: FakeCall[]; prs: RawPr[] }

type Options = {
  status?: number
  pageSize?: number
  /** Statuses by commit hash; a number answers that commit's statuses with that HTTP status. */
  statuses?: Record<string, RawStatus[] | number>
}

const API = 'https://api.bitbucket.org/2.0'

export function makeFakeBitbucket(prs: RawPr[], { status, pageSize, statuses = {} }: Options = {}): FakeBitbucket {
  const calls: FakeCall[] = []
  const fake: Fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    const headers = new Headers(init?.headers)
    calls.push({ method, url, body, auth: headers.get('authorization') })
    if (status !== undefined) return json(status, { type: 'error', error: { message: `fake ${status}` } })

    const path = url.pathname.replace(/^\/2\.0/, '')
    if (path === '/user') return json(200, { display_name: 'Jo' })
    const commit = /^\/repositories\/[^/]+\/[^/]+\/commit\/([^/]+)\/statuses$/.exec(path)
    if (commit) {
      const listed = statuses[commit[1]] ?? []
      if (typeof listed === 'number') return json(listed, { type: 'error', error: { message: `fake ${listed}` } })
      return page(url, listed, pageSize)
    }
    const one = /^\/repositories\/[^/]+\/[^/]+\/pullrequests\/(\d+)$/.exec(path)
    if (one) {
      const pr = prs.find((p) => p.id === Number(one[1]))
      if (!pr) return json(404, { type: 'error', error: { message: 'No such PR' } })
      if (method === 'PUT') {
        const name = (body as { destination?: { branch?: { name?: string } } }).destination?.branch?.name
        if (name) pr.destination = { branch: { name } }
      }
      return json(200, pr)
    }
    if (/^\/repositories\/[^/]+\/[^/]+\/pullrequests$/.test(path)) return page(url, filter(prs, url.searchParams.get('q') ?? ''), pageSize)
    return json(404, { type: 'error', error: { message: `fake has no ${path}` } })
  }
  return { fetch: fake, calls, prs }
}

/** The subset of Bitbucket's query language the plugin sends: `~` and `=` on branch names, OR'd states. */
function filter(prs: RawPr[], q: string): RawPr[] {
  const contains = /source\.branch\.name ~ "([^"]*)"/.exec(q)?.[1]
  const into = /destination\.branch\.name = "([^"]*)"/.exec(q)?.[1]
  const states = [...q.matchAll(/state = "([A-Z]+)"/g)].map((m) => m[1])
  return prs.filter(
    (p) =>
      (contains === undefined || p.source.branch.name.includes(contains)) &&
      (into === undefined || p.destination.branch.name === into) &&
      (states.length === 0 || states.includes(p.state))
  )
}

function page(url: URL, values: unknown[], pageSize?: number): Response {
  const size = pageSize ?? Number(url.searchParams.get('pagelen') ?? 10)
  const number = Number(url.searchParams.get('page') ?? 1)
  const slice = values.slice((number - 1) * size, number * size)
  const more = number * size < values.length
  const next = new URL(url)
  next.searchParams.set('page', String(number + 1))
  return json(200, { values: slice, ...(more && { next: next.toString() }) })
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A PR as Bitbucket's API returns it. */
export const pr = (
  id: number,
  sourceBranch: string,
  destinationBranch: string,
  state = 'OPEN',
  draft = false,
  sourceCommit: string | null = null
): RawPr => ({
  id,
  title: `PR ${id}`,
  description: `About ${id}`,
  state,
  draft,
  links: { html: { href: `https://bitbucket.org/ws/repo/pull-requests/${id}` } },
  source: { branch: { name: sourceBranch }, commit: sourceCommit ? { hash: sourceCommit } : null },
  destination: { branch: { name: destinationBranch } },
  reviewers: [{ uuid: '{r-1}' }]
})

/** A CI status on `commit`. */
export const ciStatus = (commit: string, state: string, name: string): RawStatus => ({
  key: name,
  name,
  state,
  url: `https://ci/${name}`,
  commit: { hash: commit }
})

export { API }
