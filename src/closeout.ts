// Close out: what happens to a stack's workspaces and branches once every PR of its key is merged or
// declined, in every repo that has the key. Gathering reads git; planning is pure, so the rules live in
// one tested function. Nothing here changes anything.
import type { HostName, PrInfo } from './pr-host'
import { parseStackBranch, real, type Git } from './stack'

/** One `<key>_<n>` branch in one repo, as git has it. */
export type BranchFacts = {
  branch: string
  /** Local tip, or null when only origin has it. */
  localTip: string | null
  /** Origin's tip, or null when origin doesn't have it (the host deleted it on merge, or it was never pushed). */
  originTip: string | null
  /**
   * The worktree that has it checked out, if any (its real path); `main` when that's the repo's main
   * folder, `dirty` when it has uncommitted changes or git couldn't tell.
   */
  checkedOut: { path: string; main: boolean; dirty: boolean } | null
  /**
   * The local tip's work is in its PR: the tip is the PR's source commit or behind it, or every change on
   * it is in the default branch under some commit (a rebase or squash merged a rewritten copy). False
   * when git can't tell.
   */
  localInPr: boolean
  /** The same for origin's tip. */
  originInPr: boolean
  /** How many of the local tip's commits have no copy in the default branch; null when git can't say. */
  localExtra: number | null
  /** The same for origin's tip. */
  originExtra: number | null
  /** How many of the local tip's commits origin's copy lacks; null with no origin copy. Forget reads it. */
  localAhead?: number | null
}

/** A repo that has the key's branches. */
export type RepoFacts = {
  name: string
  path: string
  /** The repo's main folder: workspaces there are skipped, not completed. */
  mainPath: string
  /** origin's develop, main or master: where a released checkout goes; null when origin has none. */
  defaultBranch: string | null
  /** The key's PRs by source branch, or null when they couldn't be read. */
  prs: Record<string, PrInfo> | null
  branches: BranchFacts[]
}

/** An Orca workspace on one of the key's branches. `path` is as Orca lists it; `folder` is its real path. */
export type WorkspaceFacts = { id: string; path: string; folder: string; branch: string; repo: string; main: boolean; dirty: boolean }

/** Why a checkout keeps its branch, so the branch stays too. */
export type HoldReason =
  /** It has uncommitted changes, or git couldn't tell: moving it could carry them off. */
  | 'uncommitted'
  /** A worktree Orca doesn't list: not the plugin's to move. */
  | 'outside-orca'
  /** origin has no develop, main or master to move it to. */
  | 'no-default'

/** Why a copy of a branch stays. */
export type KeepReason =
  | HoldReason
  /** It has commits the PR didn't merge, or git can't show it doesn't. */
  | 'not-in-pr'
  /** Forget: it has commits origin's copy lacks, so the local copy holds the only one. */
  | 'not-on-origin'

/**
 * A checkout of one of the key's branches, and how Close out frees the branch before deleting it: the
 * repo's main folder switches to the default branch (the worker fast-forwards it to origin's first); a workspace is detached at origin's, since the main
 * folder usually has the default branch and git won't check it out twice.
 */
export type ReleasePlan = { repo: string; branch: string; path: string; main: boolean } & (
  | { action: 'release'; to: string }
  | { action: 'keep'; reason: HoldReason }
)

/**
 * What happens to one copy (local or origin) of a branch. `gone`: there's no copy. `opt-in`: its PR was
 * declined, so it holds the only copy of that work, and it's deleted only when the person ticks it.
 */
export type CopyPlan =
  | { action: 'delete'; tip: string }
  | { action: 'opt-in'; tip: string }
  | { action: 'keep'; reason: HoldReason }
  /** Kept for commits the PR didn't merge, or Forget's commits origin lacks: how many (when git can count them), at this tip. */
  | { action: 'keep'; reason: 'not-in-pr' | 'not-on-origin'; commits?: number; tip: string }
  | { action: 'gone' }
  /** Not this run's to touch: Forget never plans origin's copy. */
  | { action: 'skip' }

export type BranchPlan = {
  repo: string
  branch: string
  /** The branch's merged or declined PR; null in Forget, which reads none. */
  pr: { id: number; state: 'MERGED' | 'DECLINED'; host: HostName } | null
  local: CopyPlan
  origin: CopyPlan
}

export type WorkspacePlan = WorkspaceFacts & ({ action: 'complete' } | { action: 'skip'; reason: 'main-folder' })

export type CloseOutPlan =
  /**
   * Close out isn't offered: PRs couldn't be read in `repos`, or `branches` have an open PR or none.
   * `host` is the first PR's, for the words; absent with no PRs at all.
   */
  | { kind: 'not-offered'; reason: 'prs-unavailable'; repos: string[] }
  | { kind: 'not-offered'; reason: 'unfinished'; branches: string[]; host?: HostName }
  /** `mode: 'forget'`: Forget's plan, a stack that isn't yours taken off this machine (see `planForget`). */
  | { kind: 'plan'; key: string; workspaces: WorkspacePlan[]; releases: ReleasePlan[]; branches: BranchPlan[]; mode?: 'forget' }

/**
 * Close out is offered only when every repo's PRs were read and every branch's PR is merged or declined:
 * git alone can't see a squash merge, and a wrong guess deletes work. Merged copies are deleted when git
 * shows they hold nothing the PR didn't; declined ones wait for an opt-in. Git can't delete a checked-out
 * branch, so each checkout is released first when it's clean and is the main folder or an Orca
 * workspace; one that can't be keeps its branch, saying why.
 */
export function planCloseOut(key: string, repos: RepoFacts[], workspaces: WorkspaceFacts[]): CloseOutPlan {
  const unread = repos.filter((r) => r.prs === null).map((r) => r.name)
  if (unread.length) return { kind: 'not-offered', reason: 'prs-unavailable', repos: unread }

  const unfinished = repos.flatMap((r) => r.branches.filter((b) => !isDone(r.prs![b.branch])).map((b) => b.branch))
  if (unfinished.length) {
    const host = repos.flatMap((r) => Object.values(r.prs!))[0]?.host
    return { kind: 'not-offered', reason: 'unfinished', branches: unfinished, ...(host && { host }) }
  }

  const ours = workspaces.filter((w) => parseStackBranch(w.branch)?.key === key)
  const releases = repos.flatMap((repo) => planReleases(key, repo, ours))
  const branches = repos.flatMap((repo) =>
    repo.branches.map((b): BranchPlan => {
      const pr = repo.prs![b.branch]
      const merged = pr.state === 'MERGED'
      const release = releases.find((r) => r.repo === repo.name && r.branch === b.branch) ?? null
      return {
        repo: repo.name,
        branch: b.branch,
        pr: { id: pr.id, state: merged ? 'MERGED' : 'DECLINED', host: pr.host },
        local: localPlan(b, merged, release),
        origin: originPlan(b, merged)
      }
    })
  )

  return {
    kind: 'plan',
    key,
    workspaces: ours.map((w) => (w.main ? { ...w, action: 'skip', reason: 'main-folder' } : { ...w, action: 'complete' })),
    releases,
    branches
  }
}

/**
 * Forget: a stack that isn't yours, off this machine. Each checkout moves off its branch as in Close
 * out, then each local copy is deleted when origin has all of it (or, with no origin copy, the default
 * branch does); one with commits origin lacks is kept, for Delete anyway. Origin's copies and the PRs
 * are never touched or read, and nothing is marked Completed: the stack is its owner's.
 */
export function planForget(key: string, repos: RepoFacts[], workspaces: WorkspaceFacts[]): CloseOutPlan {
  const ours = workspaces.filter((w) => parseStackBranch(w.branch)?.key === key)
  const releases = repos.flatMap((repo) => planReleases(key, repo, ours))
  const branches = repos.flatMap((repo) =>
    repo.branches
      .filter((b) => b.localTip !== null)
      .map((b): BranchPlan => {
        const release = releases.find((r) => r.repo === repo.name && r.branch === b.branch) ?? null
        return { repo: repo.name, branch: b.branch, pr: null, local: forgetPlan(b, release), origin: { action: 'skip' } }
      })
  )
  return { kind: 'plan', mode: 'forget', key, workspaces: [], releases, branches }
}

function forgetPlan(b: BranchFacts, release: ReleasePlan | null): CopyPlan {
  if (b.localTip === null) return { action: 'gone' }
  if (release?.action === 'keep') return { action: 'keep', reason: release.reason }
  const lacking = b.originTip === null ? b.localExtra : (b.localAhead ?? null)
  if (lacking === 0) return { action: 'delete', tip: b.localTip }
  return { action: 'keep', reason: 'not-on-origin', tip: b.localTip, ...(lacking !== null && { commits: lacking }) }
}

/**
 * How each checkout of the key's branches in `repo` is moved off it: only the main folder or one of
 * the key's Orca workspaces, and only when clean. Needs no PRs, so a release can be re-checked alone.
 */
export function planReleases(key: string, repo: RepoFacts, workspaces: WorkspaceFacts[]): ReleasePlan[] {
  const orca = new Set(workspaces.filter((w) => parseStackBranch(w.branch)?.key === key).map((w) => w.folder))
  return repo.branches.flatMap((b) => {
    const release = releasePlan(repo, b, orca)
    return release ? [release] : []
  })
}

function releasePlan(repo: RepoFacts, b: BranchFacts, orca: Set<string>): ReleasePlan | null {
  const at = b.checkedOut
  if (!at) return null
  const where = { repo: repo.name, branch: b.branch, path: at.path, main: at.main }
  if (!at.main && !orca.has(at.path)) return { ...where, action: 'keep', reason: 'outside-orca' }
  if (at.dirty) return { ...where, action: 'keep', reason: 'uncommitted' }
  if (!repo.defaultBranch) return { ...where, action: 'keep', reason: 'no-default' }
  return { ...where, action: 'release', to: at.main ? repo.defaultBranch : `origin/${repo.defaultBranch}` }
}

function localPlan(b: BranchFacts, merged: boolean, release: ReleasePlan | null): CopyPlan {
  if (b.localTip === null) return { action: 'gone' }
  if (release?.action === 'keep') return { action: 'keep', reason: release.reason }
  if (!merged) return { action: 'opt-in', tip: b.localTip }
  if (b.localInPr) return { action: 'delete', tip: b.localTip }
  return { action: 'keep', reason: 'not-in-pr', tip: b.localTip, ...(b.localExtra !== null && { commits: b.localExtra }) }
}

function originPlan(b: BranchFacts, merged: boolean): CopyPlan {
  if (b.originTip === null) return { action: 'gone' }
  if (!merged) return { action: 'opt-in', tip: b.originTip }
  if (b.originInPr) return { action: 'delete', tip: b.originTip }
  return { action: 'keep', reason: 'not-in-pr', tip: b.originTip, ...(b.originExtra !== null && { commits: b.originExtra }) }
}

/** Merged or declined. No PR, or an open one, isn't done. */
const isDone = (pr: PrInfo | undefined) => !!pr && pr.state !== 'OPEN'

/** Reads the key's branches in `path` from git: tips, where each is checked out, and whether each tip is in its PR. */
export async function gatherRepo(
  git: Git,
  { name, path, key, prs }: { name: string; path: string; key: string; prs: Record<string, PrInfo> | null }
): Promise<RepoFacts> {
  const run = (...args: string[]) => git(path, args)
  const refs = await run('for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${key}_*`, `refs/remotes/origin/${key}_*`)
  const local = new Map<string, string>()
  const origin = new Map<string, string>()
  for (const line of refs.stdout.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ')
    const remote = ref.startsWith('refs/remotes/origin/')
    const branch = ref.replace(remote ? 'refs/remotes/origin/' : 'refs/heads/', '')
    if (parseStackBranch(branch)?.key !== key) continue
    const tips = remote ? origin : local
    tips.set(branch, sha)
  }

  const { mainPath, byBranch } = await worktrees(run)
  let defaultBranch: string | null = null
  for (const candidate of ['develop', 'main', 'master']) {
    if ((await run('show-ref', '--verify', '--quiet', `refs/remotes/origin/${candidate}`)).code === 0) {
      defaultBranch = candidate
      break
    }
  }
  // Uncommitted changes, or a folder git can't read (deleted, still listed): either way, don't move it.
  const dirty = async (at: string) => {
    const status = await git(at, ['status', '--porcelain'])
    return status.code !== 0 || status.stdout !== ''
  }
  // A tip is in its PR when it is the PR's source commit or an ancestor of it. Bitbucket's hash can be
  // short; git resolves it when the commit is here, and says no when it isn't.
  // Or, with the default branch known: `git cherry` lists the tip's commits with no copy there as `+`.
  const extra = async (tip: string | null): Promise<number | null> => {
    if (!tip || !defaultBranch) return null
    const cherry = await run('cherry', `refs/remotes/origin/${defaultBranch}`, tip)
    return cherry.code === 0 ? cherry.stdout.split('\n').filter((line) => line.startsWith('+')).length : null
  }
  const inPr = async (tip: string | null, source: string | null | undefined, extraCommits: number | null) => {
    if (!tip) return false
    if (source && (await run('merge-base', '--is-ancestor', tip, source)).code === 0) return true
    return extraCommits === 0
  }

  const names = [...new Set([...local.keys(), ...origin.keys()])].sort(
    (a, b) => parseStackBranch(a)!.position - parseStackBranch(b)!.position
  )
  const branches: BranchFacts[] = []
  for (const branch of names) {
    const source = prs?.[branch]?.sourceCommit
    const localTip = local.get(branch) ?? null
    const originTip = origin.get(branch) ?? null
    const at = byBranch.get(branch)
    const [localExtra, originExtra] = [await extra(localTip), await extra(originTip)]
    const ahead = localTip && originTip ? await run('rev-list', '--count', `${originTip}..${localTip}`) : null
    branches.push({
      branch,
      localTip,
      originTip,
      checkedOut: at ? { path: at, main: at === mainPath, dirty: await dirty(at) } : null,
      localInPr: await inPr(localTip, source, localExtra),
      originInPr: await inPr(originTip, source, originExtra),
      localExtra,
      originExtra,
      localAhead: ahead?.code === 0 ? Number(ahead.stdout) : null
    })
  }
  return { name, path, mainPath, defaultBranch, prs, branches }
}

/** Every worktree of the repo by branch, and the main one's path (git lists it first). Paths are real paths. */
export async function worktrees(run: (...args: string[]) => Promise<{ code: number; stdout: string }>) {
  const list = await run('worktree', 'list', '--porcelain')
  const byBranch = new Map<string, string>()
  let mainPath = ''
  let path: string | null = null
  for (const line of list.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      path = real(line.slice('worktree '.length))
      if (!mainPath) mainPath = path
    } else if (line.startsWith('branch refs/heads/') && path) {
      byBranch.set(line.slice('branch refs/heads/'.length), path)
    }
  }
  return { mainPath, byBranch }
}
