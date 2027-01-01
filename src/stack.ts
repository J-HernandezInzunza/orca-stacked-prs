// Finds the stack the checked-out branch belongs to, by the stacked-branch convention:
// branches `<KEY>_<n>`, `_1` targets the default branch, `_n` targets `_<n-1>`, and a parent
// that merged falls through to the default branch, whether or not origin kept it. A stack can start above `_1`
// when its numbering carries on from another repo's stack for the same ticket: its lowest branch
// targets the default branch. Read-only: never fetches, and moves no refs.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { BASE_CONFIG, isAside, parseStackBranch } from './names'
import { listWorktrees, real } from './worktrees'

export type Git = (
  cwd: string,
  args: string[],
  env?: Record<string, string>,
  /** What it reads from stdin. */
  input?: string
) => Promise<{ code: number; stdout: string; stderr?: string }>

export type ParentReason =
  /** `_1`, or the lowest branch when nothing below it exists in this repo: targets the default branch. */
  | 'default'
  /** Targets the branch below it. */
  | 'previous'
  /** The branch below merged and is gone from origin, so it targets the default branch. */
  | 'merged-previous'
  /** The branch below isn't in this repo (another repo's part of the ticket), and this one is built on the next one down. */
  | 'skipped'
  /** The branch below is gone and not known to be merged; nothing is guessed. */
  | 'missing'

export type StackEntry = {
  branch: string
  position: number
  parent: string | null
  parentReason: ParentReason
  /**
   * With `skipped`: the numbers between this branch and its parent, none of them in this repo.
   * With `merged-previous`: the numbers between this branch and the merged one below, when they skip.
   */
  skipped?: string[]
  local: boolean
  onOrigin: boolean
  /** Commits on this branch not in its parent; null without a parent. */
  ahead: number | null
  /** Commits in its parent not on this branch; null without a parent. */
  behind: number | null
  /** Its latest commit, as `<short id> <subject>`. Not in an answer the panel kept from before it was read. */
  commit?: string
  /** Short id of the commit in its parent that it's built on: the parent's latest only when `behind` is 0. */
  sitsOn?: string
  /** Path of another worktree that has this branch checked out, or null. */
  worktree: string | null
  /** Local and origin differ, or origin doesn't have it yet. */
  needsPush: boolean
  /**
   * Commits on origin's copy that the local branch lacks, as `<short id> <subject>`: what a push would
   * overwrite. Merges, commits in the default branch, and rewritten copies of local commits (a rebase)
   * don't count.
   */
  originOnly: string[]
  /** Origin's copy of the parent branch has this branch in it: its PR merged into the parent, not the default branch. */
  mergedInto: string | null
  /**
   * Every commit on it is already in origin's default branch (merged, or nothing of its own), as is or
   * as the same change under another id (rebased or cherry-picked onto it, or squashed: one commit
   * for all of them, unless the squash was edited while merging).
   */
  inDefault: boolean
  /**
   * A merge commit on origin's default branch brought this branch's tip in (Decision 5: merge commits),
   * or every commit of its own landed there under another id.
   */
  merged: boolean
}

export type StackResult =
  | { kind: 'none'; reason: 'detached' | 'not-a-repo' }
  | { kind: 'standalone'; branch: string }
  | {
      kind: 'stack'
      key: string
      current: string
      defaultBranch: string | null
      /** When origin was last fetched here (ms), by the panel or anyone else; null if never. */
      fetchedAt: number | null
      entries: StackEntry[]
    }

/**
 * A stack read by its key: the same, except `current` is the stack branch checked out here, or null
 * when HEAD is on something else (the default branch, another stack, detached).
 */
export type KeyedStack = Omit<Extract<StackResult, { kind: 'stack' }>, 'current'> & { current: string | null }
export type KeyedStackResult = { kind: 'none'; reason: 'not-a-repo' } | KeyedStack

/** `identity` is the author, the second it was made and the subject, which a rebase and an amend keep. */
type Commit = { id: string; identity: string; isAsMade: boolean }

/** Newest first. */
async function commitsIn(git: Git, repo: string, range: string[]): Promise<Commit[] | null> {
  const { code, stdout } = await git(repo, ['log', '--format=%H%x00%at%x00%ct%x00%ae%x00%s', ...range])
  if (code !== 0) return null
  return stdout.split('\n').filter(Boolean).map((line) => {
    const [id, authored, committed, ...rest] = line.split('\0')
    return { id, identity: [authored, ...rest].join('\0'), isAsMade: authored === committed }
  })
}

/** The files each of `commits` changes; none for a merge. */
async function filesOf(git: Git, repo: string, commits: Commit[]): Promise<Map<string, string[]>> {
  const ids = commits.map(({ id }) => id)
  const { stdout } = await git(repo, ['log', '--no-walk=unsorted', '--name-only', '--no-renames', '--format=%x00%H', ...ids])
  return new Map(stdout.split('\0').slice(1).map((block) => block.split('\n').filter(Boolean)).map(([id, ...files]) => [id, files]))
}

/**
 * The ones of `mine` that `theirs` has too: as is, or as another version of the same work, whatever resolving a conflict or an
 * amend did to its content. Two can have one identity and not be versions of each other, as a script makes several "wip"
 * commits in one second. Taking them for the same would leave one out, so:
 * - each of `theirs` stands for one of `mine`, the oldest
 * - two that are both as they were first made never match: a rebase or an amend gives one of them a later date
 * - two that change different files don't either
 */
async function inBoth(git: Git, repo: string, mine: Commit[], theirs: Commit[]): Promise<Set<string>> {
  const ids = new Set(mine.map(({ id }) => id))
  const both = new Set(theirs.map(({ id }) => id).filter((id) => ids.has(id)))
  const alikeIn = (commits: Commit[], others: Commit[]) => {
    const identities = new Set(others.map(({ identity }) => identity))
    return commits.filter(({ id, identity }) => !both.has(id) && identities.has(identity)).reverse()
  }
  const alike = alikeIn(mine, theirs)
  const versions = alikeIn(theirs, mine)
  if (!alike.length || !versions.length) return both

  const files = await filesOf(git, repo, [...alike, ...versions])
  const isSameWork = (a: Commit, b: Commit) => {
    if (a.identity !== b.identity || (a.isAsMade && b.isAsMade)) return false
    const [inA, inB] = [files.get(a.id) ?? [], files.get(b.id) ?? []]
    return !inA.length || !inB.length || inA.some((file) => inB.includes(file))
  }
  for (const commit of alike) {
    const at = versions.findIndex((version) => isSameWork(commit, version))
    if (at < 0) continue
    versions.splice(at, 1)
    both.add(commit.id)
  }
  return both
}

/** Non-merge commits in `theirs` that none of `ours` has, in any version, leaving out the default branch's. */
export async function commitsOnlyIn(git: Git, repo: string, theirs: string, ours: string[], defaultRef: string | null) {
  const notDefault = defaultRef ? [`^${defaultRef}`] : []
  const listed = await commitsIn(git, repo, ['--no-merges', theirs, ...notDefault, ...ours.map((ref) => `^${ref}`)])
  if (!listed?.length) return []
  const have = await inBoth(git, repo, listed, (await commitsIn(git, repo, ['--no-merges', ...ours, ...notDefault, `^${theirs}`])) ?? [])
  return listed.filter(({ id }) => !have.has(id)).map(({ id, identity }) => `${id.slice(0, 7)} ${identity.split('\0')[2]}`)
}

/**
 * Where `branch`'s own commits start on `parent`: the newest commit on it that `parent` also has, as is or in another version.
 * Null when they share nothing outside the default branch. Rebasing `upstream..branch` moves just its own commits, whatever
 * happened to the parent since.
 */
export async function forkPoint(git: Git, repo: string, branch: string, parent: string, defaultRef: string | null) {
  const notDefault = defaultRef ? [`^${defaultRef}`] : []
  const [mine, theirs] = await Promise.all([branch, parent].map((ref) => commitsIn(git, repo, [ref, ...notDefault])))
  if (!mine || !theirs) return null
  const shared = await inBoth(git, repo, mine, theirs)
  return mine.find(({ id }) => shared.has(id))?.id ?? null
}

/** Fixed for the squash check's commit, so the same tree on the same base is always the same object. */
const SQUASH_CHECK_ENV = {
  GIT_AUTHOR_NAME: 'stacked-prs',
  GIT_AUTHOR_EMAIL: 'stacked-prs@localhost',
  GIT_AUTHOR_DATE: '@0 +0000',
  GIT_COMMITTER_NAME: 'stacked-prs',
  GIT_COMMITTER_EMAIL: 'stacked-prs@localhost',
  GIT_COMMITTER_DATE: '@0 +0000'
}

export const runGit: Git = (cwd, args, env, input) =>
  new Promise((resolve) => {
    const child = execFile('git', args, { cwd, encoding: 'utf8', ...(env ? { env: { ...process.env, ...env } } : {}) }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
    // A git that ends before it read all of it says why itself.
    child.stdin?.on('error', () => {}).end(input)
  })

export { parseStackBranch }

/**
 * The branch on origin this repo's stacks sit on, or null. The person's own choice (`BASE_CONFIG`) wins,
 * and one origin lacks is null, never a guess: Update would rebase onto it. Else develop, main or master,
 * then the default origin names (origin/HEAD). That's last because it goes stale: a clone keeps the one it
 * was made with, and a team on develop often leaves it at an old master. Never a stack branch.
 */
export async function resolveBase(git: Git, repo: string): Promise<string | null> {
  const prefix = 'refs/remotes/origin/'
  const chosen = (await git(repo, ['config', '--get', BASE_CONFIG])).stdout
  const named = chosen ? '' : (await git(repo, ['symbolic-ref', '--quiet', `${prefix}HEAD`])).stdout
  const head = named.startsWith(prefix) ? named.slice(prefix.length) : null
  const candidates = (chosen ? [chosen] : ['develop', 'main', 'master', head]).filter(
    (b): b is string => b !== null && b !== 'HEAD' && !parseStackBranch(b)
  )
  if (!candidates.length) return null
  const listed = await git(repo, ['for-each-ref', '--format=%(refname)', ...candidates.map((b) => prefix + b)])
  const onOrigin = new Set(listed.stdout.split('\n'))
  return candidates.find((b) => onOrigin.has(prefix + b)) ?? null
}

/**
 * Without `key`, the stack checked out in `repo` (HEAD names it). With `key`, that key's stack in the
 * repo, wherever HEAD is: `current` is the branch there when it's one of the stack's.
 */
export function discoverStack(git: Git, repo: string): Promise<StackResult>
export function discoverStack(git: Git, repo: string, key: string): Promise<KeyedStackResult>
export function discoverStack(git: Git, repo: string, key?: string): Promise<StackResult | KeyedStackResult>
export async function discoverStack(git: Git, repo: string, wanted?: string): Promise<StackResult | KeyedStackResult> {
  const run = (...args: string[]) => git(repo, args)
  const ok = async (...args: string[]) => (await run(...args)).code === 0

  const head = await run('branch', '--show-current')
  if (head.code !== 0) return { kind: 'none', reason: 'not-a-repo' }
  const onHead = head.stdout ? parseStackBranch(head.stdout) : null
  let key: string
  let current: string | null
  if (wanted !== undefined) {
    key = wanted
    current = onHead?.key === wanted ? head.stdout : null
  } else {
    if (!head.stdout) return { kind: 'none', reason: 'detached' }
    if (!onHead) return { kind: 'standalone', branch: head.stdout }
    key = onHead.key
    current = head.stdout
  }

  const defaultBranch = await resolveBase(git, repo)

  const refs = await run(
    'for-each-ref',
    '--format=%(refname)%00%(objectname:short=7) %(contents:subject)',
    `refs/heads/${key}_*`,
    `refs/remotes/origin/${key}_*`
  )
  const local = new Set<number>()
  const onOrigin = new Set<number>()
  const commits = new Map<string, string>()
  for (const line of refs.stdout.split('\n').filter(Boolean)) {
    const [ref, commit] = line.split('\0')
    commits.set(ref, commit)
    const remote = ref.startsWith('refs/remotes/origin/')
    const name = ref.replace(remote ? 'refs/remotes/origin/' : 'refs/heads/', '')
    const branch = parseStackBranch(name)
    if (!branch || branch.key !== key) continue
    ;(remote ? onOrigin : local).add(branch.position)
  }

  const worktrees = await otherWorktrees(git, repo)
  const branchName = (position: number) => `${key}_${position}`
  // Local first: restacking works on local branches.
  const refFor = (position: number) =>
    local.has(position) ? `refs/heads/${branchName(position)}` : `refs/remotes/origin/${branchName(position)}`
  const defaultRef = defaultBranch ? `refs/remotes/origin/${defaultBranch}` : null
  // Tips that a merge commit on the default branch merged in: every parent after the first.
  const mergedTips = new Set<string>()
  if (defaultRef) {
    const merges = await run('rev-list', '--merges', '--parents', '-n', '500', defaultRef)
    for (const line of merges.stdout.split('\n').filter(Boolean)) {
      for (const parent of line.split(' ').slice(2)) mergedTips.add(parent)
    }
  }

  // Several commits squashed into one: the branch's whole change, as one commit on its merge base, is
  // in the default branch. The commit is written but never referenced, with fixed names and dates so
  // reading the same branch again writes nothing new.
  const squashedIn = async (ref: string, defaultRef: string) => {
    const base = await run('merge-base', defaultRef, ref)
    if (base.code !== 0) return false
    const whole = await git(repo, ['commit-tree', `${ref}^{tree}`, '-p', base.stdout, '-m', 'stacked-prs squash check'], SQUASH_CHECK_ENV)
    if (whole.code !== 0) return false
    return (await run('cherry', defaultRef, whole.stdout)).stdout === `- ${whole.stdout}`
  }

  // In the default branch: an ancestor of it, or each of its own commits is there under another id
  // (`git cherry` marks those `-`), or all of them as one squash, which leaves it merged without a merge commit.
  const landedAs = new Map<string, Promise<'ancestor' | 'patch' | null>>()
  const landed = (ref: string): Promise<'ancestor' | 'patch' | null> => {
    if (!landedAs.has(ref)) landedAs.set(ref, (async () => {
      if (defaultRef === null) return null
      if (await ok('merge-base', '--is-ancestor', ref, defaultRef)) return 'ancestor'
      const cherry = await run('cherry', defaultRef, ref)
      if (cherry.code !== 0 || !cherry.stdout) return null
      const lines = cherry.stdout.split('\n')
      if (lines.every((line) => line.startsWith('-'))) return 'patch'
      return lines.length > 1 && (await squashedIn(ref, defaultRef)) ? 'patch' : null
    })())
    return landedAs.get(ref)!
  }

  // Merged: every copy there is (local, origin) has landed in the default branch. Origin may keep a merged
  // branch (GitHub does unless the repo deletes them), so being on origin doesn't mean unmerged; but a
  // copy with commits added after the merge does.
  const merged = async (position: number) => {
    const refs = [
      local.has(position) && `refs/heads/${branchName(position)}`,
      onOrigin.has(position) && `refs/remotes/origin/${branchName(position)}`
    ].filter((ref): ref is string => !!ref)
    for (const ref of refs) if ((await landed(ref)) === null) return false
    return refs.length > 0
  }

  // Built on `lower`: it has one of lower's commits outside the default branch, as is or as a
  // rewritten copy (lower was rebased since, and this branch wasn't).
  const builtOn = async (lower: string, ref: string) => (await forkPoint(git, repo, ref, lower, defaultRef)) !== null


  // An older commit of the parent when that moved ahead, and this branch's own copy of it when that was rewritten.
  const placeOn = async (parentRef: string, ref: string, behind: number | null) => {
    const latest = behind === 0 && commits.get(parentRef)
    if (latest) return latest.split(' ')[0]
    const fork = behind === 0 ? parentRef : parentRef === defaultRef ? null : await forkPoint(git, repo, ref, parentRef, defaultRef)
    const place = fork ?? (await run('merge-base', parentRef, ref)).stdout
    return place ? (await run('rev-parse', '--short=7', place)).stdout || undefined : undefined
  }

  const tipOf = async (ref: string) => (await run('rev-parse', ref)).stdout
  // Merged = a merge commit brought this tip in, and the branch had commits of its own
  // (an empty branch shares its parent's tip, which may itself be a merged tip).
  const mergedIn = async (ref: string, parentRef: string | null) => {
    const tip = await tipOf(ref)
    if (!mergedTips.has(tip)) return false
    return parentRef === null || (await tipOf(parentRef)) !== tip
  }

  const positions = [...new Set([...local, ...onOrigin])].sort((a, b) => a - b)
  const entries: StackEntry[] = []
  // Read beside the rest, since nothing else waits for them.
  const places: Promise<string | undefined>[] = []
  for (const position of positions) {
    const branch = branchName(position)
    let parent: string | null = null
    let parentRef: string | null = null
    let parentReason: ParentReason = 'missing'
    let skipped: string[] | undefined
    // With merged-previous, the merged branch it was built on: an empty branch shares that one's tip.
    let builtOnRef: string | null = null

    if (position === positions[0] && !local.has(position - 1) && !onOrigin.has(position - 1)) {
      parent = defaultBranch
      parentRef = defaultRef
      parentReason = defaultBranch ? 'default' : 'missing'
    } else {
      const below = position - 1
      const belowOnOrigin = onOrigin.has(below)
      const belowMerged = await merged(below)
      if (belowMerged) {
        parent = defaultBranch
        parentRef = defaultRef
        parentReason = 'merged-previous'
        builtOnRef = refFor(below)
      } else if (belowOnOrigin || local.has(below)) {
        parent = branchName(below)
        parentRef = refFor(below)
        parentReason = 'previous'
      } else {
        // A gap: the numbers carry on in another repo. Built on the next branch down means it's the parent.
        const lower = positions.filter((p) => p < position).pop()
        // Once that branch merges, the shared commits are in the default branch, so it falls through
        // like merged-previous does.
        const lowerMerged = lower !== undefined && (await merged(lower))
        if (lowerMerged) {
          parent = defaultBranch
          parentRef = defaultRef
          parentReason = 'merged-previous'
          builtOnRef = refFor(lower)
          skipped = range(lower + 1, position).map(branchName)
        } else if (lower !== undefined && (await builtOn(refFor(lower), refFor(position)))) {
          parent = branchName(lower)
          parentRef = refFor(lower)
          parentReason = 'skipped'
          skipped = range(lower + 1, position).map(branchName)
        }
      }
    }

    let ahead: number | null = null
    let behind: number | null = null
    if (parentRef) {
      const counts = await run('rev-list', '--left-right', '--count', `${parentRef}...${refFor(position)}`)
      if (counts.code === 0) {
        const [left, right] = counts.stdout.split(/\s+/).map(Number)
        behind = left
        ahead = right
      }
    }

    const inDefaultAs = await landed(refFor(position))
    const inDefault = inDefaultAs !== null
    // A branch already in the default branch has nothing to push, even once origin deletes it.
    let needsPush = false
    let originOnly: string[] = []
    if (local.has(position) && !inDefault) {
      const localTip = await run('rev-parse', `refs/heads/${branch}`)
      const originTip = onOrigin.has(position) ? await run('rev-parse', `refs/remotes/origin/${branch}`) : null
      needsPush = !originTip || originTip.stdout !== localTip.stdout
      if (originTip && needsPush) {
        // Merged branches below aren't work a push loses: squashed, their commits are in the default branch as one.
        const mergedBelow = entries.filter((e) => e.inDefault).map((e) => refFor(e.position))
        const ours = [`refs/heads/${branch}`, ...mergedBelow]
        originOnly = await commitsOnlyIn(git, repo, `refs/remotes/origin/${branch}`, ours, defaultRef)
      }
    }

    // Merged into the parent on origin: origin's parent has this tip, the local parent doesn't (an
    // empty branch shares its parent's tip, which proves nothing).
    let mergedInto: string | null = null
    const parentPosition = parent === null ? null : parseStackBranch(parent)?.position
    if (
      parent !== null &&
      parentPosition != null &&
      parent !== defaultBranch &&
      local.has(position) &&
      local.has(parentPosition) &&
      onOrigin.has(parentPosition) &&
      !inDefault &&
      (await ok('merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/remotes/origin/${parent}`)) &&
      !(await ok('merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${parent}`))
    ) {
      mergedInto = parent
    }

    places.push(parentRef ? placeOn(parentRef, refFor(position), behind) : Promise.resolve(undefined))
    entries.push({
      branch,
      position,
      parent,
      parentReason,
      ...(skipped ? { skipped } : {}),
      local: local.has(position),
      onOrigin: onOrigin.has(position),
      ahead,
      behind,
      commit: commits.get(refFor(position)),
      worktree: worktrees.get(branch) ?? null,
      needsPush,
      originOnly,
      mergedInto,
      inDefault,
      merged: inDefaultAs === 'patch' || (inDefaultAs === 'ancestor' && (await mergedIn(refFor(position), builtOnRef ?? parentRef)))
    })
  }

  for (const [i, sitsOn] of (await Promise.all(places)).entries()) entries[i].sitsOn = sitsOn

  return { kind: 'stack', key, current, defaultBranch, fetchedAt: await lastFetch(run, repo), entries }
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)

/** Git rewrites FETCH_HEAD on every fetch, so its time is when origin was last fetched. */
async function lastFetch(run: (...args: string[]) => Promise<{ code: number; stdout: string }>, repo: string) {
  const path = await run('rev-parse', '--git-path', 'FETCH_HEAD')
  if (path.code !== 0) return null
  try {
    return statSync(resolve(repo, path.stdout)).mtimeMs
  } catch {
    return null
  }
}

/** Branch → path, for every worktree of this repo other than `repo` itself. */
async function otherWorktrees(git: Git, repo: string): Promise<Map<string, string>> {
  const self = real(repo)
  const others = (await listWorktrees(git, repo)).filter(({ path }) => !isAside(path) && path !== self)
  return new Map(others.flatMap(({ path, branch }) => (branch ? [[branch, path] as const] : [])))
}

/**
 * A mark that changes when a branch is switched, committed to, rebased, pushed or fetched, however that was done: comparing
 * two is far cheaper than reading a stack. Null halfway through a rebase, when the branches are between two places.
 */
export async function gitMark(git: Git, repo: string): Promise<string | null> {
  const origin = 'refs/remotes/origin/'
  // Of origin's branches only the stacks' and the bases': a big repo has thousands.
  const refs = await git(repo, ['for-each-ref', '--format=%(HEAD)%(objectname)%(refname)', 'refs/heads', ...['*_*', 'HEAD', 'develop', 'main', 'master'].map((name) => origin + name)])
  if (refs.code !== 0) return 'unreadable'
  const isOnBranch = /^\*/m.test(refs.stdout)
  if (!isOnBranch && (await isRebasing(git, repo))) return null
  return createHash('sha1').update(refs.stdout).digest('hex')
}

/** Halfway through a rebase, or with a conflict to resolve in one. */
export async function isRebasing(git: Git, repo: string): Promise<boolean> {
  const { stdout } = await git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply'])
  return stdout.split('\n').some((path) => existsSync(path))
}
