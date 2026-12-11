// Who wrote each stack in one repo: its commits off the default branch, counted by author, yours by
// user.email. Authors, not committers, so restacking someone else's branches doesn't make them yours.
import type { StackAuthors } from './protocol'
import type { Git } from './stack'

/** One ref of a stack branch, local or origin's, with its tip and the tip's author. */
export type StackRef = { key: string; ref: string; tip: string; email: string; name: string }

type Tally = Map<string, { name: string; commits: number }>

/**
 * Each key's authors in `repo`, or null when neither `user.email` nor any of `alsoMine` (your other
 * emails, from the setting) matches a commit of these stacks or of the default branch: a wrong email
 * would otherwise make every stack read as someone else's.
 * A key whose commits all reached the default branch (merged with merge commits) counts its branch
 * tips' authors instead; a tip still at the default branch's own counts for nobody.
 */
export async function countAuthors(
  git: Git,
  repo: string,
  refs: StackRef[],
  defaultRef: string,
  defaultTip: string,
  alsoMine: string[]
): Promise<Map<string, StackAuthors> | null> {
  const config = await git(repo, ['config', 'user.email'])
  const me = new Set([config.code === 0 ? config.stdout : '', ...alsoMine].map((e) => e.trim().toLowerCase()).filter(Boolean))
  if (me.size === 0 || refs.length === 0) return null

  const keyOf = new Map(refs.map((r) => [r.ref, r.key]))
  const log = await git(repo, ['log', '--no-merges', '--format=%ae%x09%an%x09%S', '--source', ...refs.map((r) => r.ref), '--not', defaultRef])
  if (log.code !== 0) return null

  const tallies = new Map<string, Tally>()
  const add = (key: string, email: string, name: string) => {
    const tally = tallies.get(key) ?? new Map()
    const found = tally.get(email.toLowerCase()) ?? { name, commits: 0 }
    found.commits += 1
    tally.set(email.toLowerCase(), found)
    tallies.set(key, tally)
  }
  for (const line of log.stdout.split('\n').filter(Boolean)) {
    const [email = '', name = '', source = ''] = line.split('\t')
    const key = keyOf.get(source)
    if (key !== undefined) add(key, email, name)
  }
  for (const key of new Set(refs.map((r) => r.key))) {
    if (tallies.has(key)) continue
    const counted = new Set<string>([defaultTip])
    for (const r of refs.filter((r) => r.key === key)) {
      if (counted.has(r.tip)) continue
      counted.add(r.tip)
      add(key, r.email, r.name)
    }
  }

  const matched = [...tallies.values()].some((tally) => [...me].some((email) => tally.has(email))) || (await authoredOn(git, repo, me, defaultRef))
  if (!matched) return null

  const authors = new Map<string, StackAuthors>()
  for (const key of new Set(refs.map((r) => r.key))) {
    const tally = tallies.get(key) ?? new Map()
    const others = [...tally]
      .filter(([email]) => !me.has(email))
      .map(([, author]) => author)
      .sort((a, b) => b.commits - a.commits || a.name.localeCompare(b.name))
    const mine = [...tally].filter(([email]) => me.has(email)).reduce((sum, [, author]) => sum + author.commits, 0)
    authors.set(key, { mine, others })
  }
  return authors
}

/** You have a commit on the default branch: your email is right, you just have no stack commits here. */
async function authoredOn(git: Git, repo: string, emails: Set<string>, ref: string): Promise<boolean> {
  // Several --author patterns match a commit by any of them.
  const authors = [...emails].map((email) => `--author=${email}`)
  const found = await git(repo, ['log', '-1', '--format=%H', '--regexp-ignore-case', '--fixed-strings', ...authors, ref])
  return found.code === 0 && found.stdout.trim() !== ''
}

/** Adds one repo's authors into what other repos already counted for the same key. */
export function mergeAuthors(into: StackAuthors | null, from: StackAuthors): StackAuthors {
  if (!into) return from
  const others = new Map(into.others.map((o) => [o.name, o.commits]))
  for (const o of from.others) others.set(o.name, (others.get(o.name) ?? 0) + o.commits)
  return {
    mine: into.mine + from.mine,
    others: [...others]
      .map(([name, commits]) => ({ name, commits }))
      .sort((a, b) => b.commits - a.commits || a.name.localeCompare(b.name))
  }
}
