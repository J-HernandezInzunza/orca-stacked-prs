// The plugin's worker: finds the focused workspace's folder, reads its stack from git and its PRs
// from its origin's host (Bitbucket or GitHub). Orca transpiles this file when it loads: no build step.
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { claudeFolder, giveUp, inClaudeFolder, terminalOf, tidy, type Terminal } from './aside'
import { checkBitbucket, readBitbucketAuth, type BitbucketAuth } from './bitbucket'
import { findClaude } from './claude'
import { prHost } from './hosts'
import { jiraTeam, ticketUrl } from './jira'
import { DECLINED_WORD, KNOWN_HOSTS, readStackPrs, type HostName, type NoHost, type PrHost, type StackPrs } from './pr-host'
import { deleteLocal, deleteOrigin, type DeleteResult } from './cleanup'
import { gatherRepo, planCloseOut, planForget, planReleases, worktrees, type HoldReason, type ReleasePlan, type RepoFacts, type WorkspaceFacts } from './closeout'
import { findOrcaCli, markCompleted, removeWorkspace, type CliResult } from './orca-cli'
import { runFile } from './run'
import type { BitbucketStatus, CheckStep, CloseOutCheck, DeleteCopy, Fix, NoWorkspace, PrsView, RepoStatus, RepoSummary, RetargetResult, StackAuthors, StackStatus, StackSummary, StackView } from './protocol'
import {
  checkWorkingTree,
  fetchOrigin,
  foldMerge,
  keepMerge,
  makeLocal,
  push,
  restack,
  takeOrigin,
  undoMerge,
  updateFromDefault,
  type FixResult,
  type HandedOver,
  type ProgressEvent,
  type PushResult,
  type RebaseStep,
  type RestackResult
} from './restack'
import { SET_BASE } from './names'
import { finishMoves } from './move'
import { discoverStack, gitMark, parseStackBranch, resolveBase, runGit } from './stack'
import { real } from './worktrees'
import { countAuthors, mergeAuthors, type StackRef } from './authors'
import { ownership, type Claims } from './stack-list'

type Folder = { path: string; id: string } | NoWorkspace

/** The folder each workspace was last found in, or null with none here: listing the workspaces is too much to do every second. */
const folders = new Map<string, string | null>()

async function focusedFolder(orca: OrcaWorkerApi): Promise<Folder> {
  const context = await orca.host.call('workspace.readContext')
  if (!context) return { kind: 'none', reason: 'no-workspace' }

  // readContext has no path. Match workspace.list by id; if the ids differ, by branch.
  const { workspaces } = await orca.host.call('workspace.list')
  const byId = workspaces.find((w) => w.id === context.workspaceId)
  const byBranch = workspaces.filter((w) => w.branch === context.branch)
  const workspace = byId ?? (byBranch.length === 1 ? byBranch[0] : undefined)
  if (!workspace) return { kind: 'none', reason: 'unresolved' }
  if (workspace.hostId !== 'local' && workspace.hostId !== null) return { kind: 'none', reason: 'not-local' }
  // Orca keeps listing a workspace whose folder was deleted outside it.
  if (!existsSync(workspace.path)) return { kind: 'none', reason: 'missing' }
  if (context.workspaceId) folders.set(context.workspaceId, workspace.path)
  return { path: workspace.path, id: workspace.id }
}

/** The workspace's git mark. A folder that isn't known, or has moved, is looked for once; reading the stack looks again. */
async function workspaceMark(orca: OrcaWorkerApi, workspaceId: string): Promise<string | null> {
  const known = folders.get(workspaceId)
  if (known === undefined || (known !== null && !existsSync(known))) {
    folders.set(workspaceId, null)
    await focusedFolder(orca)
  }
  const path = folders.get(workspaceId)
  return path ? gitMark(runGit, path) : null
}

/** The key's ticket on the Jira Cloud team the Atlassian page saved; null without one, or for a key that isn't an issue key. */
async function stackTicket(orca: OrcaWorkerApi, key: string): Promise<string | null> {
  const saved = await orca.storage.get('jiraTeam')
  return ticketUrl(typeof saved === 'string' ? jiraTeam(saved) : null, key)
}

async function focusedStack(orca: OrcaWorkerApi): Promise<StackView> {
  const folder = await focusedFolder(orca)
  if (!('path' in folder)) return folder
  let stack = await discoverStack(runGit, folder.path)
  // On no branch is how a run that was cut off leaves it.
  const isDetached = stack.kind === 'none' && stack.reason === 'detached'
  const tidied = tidyUp(orca, folder.path)
  if (isDetached) {
    await tidied
    stack = await discoverStack(runGit, folder.path)
  }
  if (stack.kind !== 'stack') return stack
  const home = await stackHome(orca, stack.key)
  const where = 'refused' in home ? { repo: basename(folder.path), repos: [basename(folder.path)] } : { repo: home.repo, repos: home.repos }
  return { ...stack, ...where, ticketUrl: await stackTicket(orca, stack.key), authors: (await stackAuthors(orca, stack.key, folder.path)).authors }
}

/**
 * A key's stack, read in the worktree Restack would run in, so `current` and each branch's "other
 * worktree" match where it acts; with none checked out, in the stack's home with `current` null.
 */
async function keyedStack(orca: OrcaWorkerApi, key: string, repo?: string): Promise<StackView> {
  const home = await workPlace(orca, key, repo)
  if ('refused' in home) return { kind: 'gone', key }
  // Nothing waits for it.
  void tidyUp(orca, home.path)
  // git.mark is then asked for it under the web panel's name for an opened stack.
  folders.set(`stack:${key}${repo ? ` ${repo}` : ''}`, home.path)
  const stack = await discoverStack(runGit, home.path, key)
  if (stack.kind !== 'stack' || !stack.entries.length) return { kind: 'gone', key }
  return {
    ...stack,
    repo: home.repo,
    repos: home.repos,
    ticketUrl: await stackTicket(orca, key),
    authors: (await stackAuthors(orca, key, home.path)).authors
  }
}

async function stackPrs(orca: OrcaWorkerApi, key: string, repo?: string): Promise<PrsView> {
  const home = await stackHome(orca, key, repo)
  if ('refused' in home) return { kind: 'unavailable', reason: 'failed', message: home.refused }
  return repoPrs(orca, home.path, key)
}

/** The Bitbucket credentials Connect Bitbucket saved; null before it, or when secrets can't be read. */
async function bitbucketAuth(orca: OrcaWorkerApi): Promise<BitbucketAuth | null> {
  try {
    return readBitbucketAuth(await orca.secrets.get('bitbucket'))
  } catch {
    return null
  }
}

/** The PR host of the repo at `path`, or why there's none. */
const repoHost = async (orca: OrcaWorkerApi, path: string) => prHost(runGit, path, process.env, await bitbucketAuth(orca))

const hasHost = (host: PrHost | NoHost): host is PrHost => !('kind' in host)

/** Why there's no host to ask, as a clause. */
function whyNoHost(host: NoHost): string {
  if (host.reason === 'cli-missing') return "gh isn't installed"
  if (host.reason === 'signed-out') return "Bitbucket isn't connected"
  return `origin isn't on ${KNOWN_HOSTS}`
}

async function repoPrs(orca: OrcaWorkerApi, path: string, key: string): Promise<StackPrs> {
  const host = await repoHost(orca, path)
  if (hasHost(host)) return readStackPrs(host, key)
  return host.reason === 'signed-out' && !(await canKeepSecrets(orca)) ? { ...host, noKeyStore: true } : host
}

/** Whether Orca has a key store to keep secrets in. An Orca too old to say is taken at its word when saving. */
async function canKeepSecrets(orca: OrcaWorkerApi): Promise<boolean> {
  try {
    return (await orca.host.call('secrets.protection')).status !== 'unavailable'
  } catch {
    return true
  }
}

/** Whether Bitbucket is connected, asking Bitbucket rather than trusting the secret. Names the email, never the token. */
async function bitbucketStatus(orca: OrcaWorkerApi): Promise<BitbucketStatus> {
  const auth = await bitbucketAuth(orca)
  if (!auth) return (await canKeepSecrets(orca)) ? { state: 'signed-out' } : { state: 'no-key-store' }
  const checked = await checkBitbucket(fetch, auth)
  if (checked.ok) return { state: 'connected', email: auth.email }
  return { state: checked.rejected ? 'rejected' : 'unchecked', email: auth.email, message: checked.message }
}

/** Saves an email and token for Bitbucket once Bitbucket takes them; saves nothing otherwise. */
async function connectBitbucket(orca: OrcaWorkerApi, input: { email: string; token: string }): Promise<{ ok: true } | { ok: false; message: string }> {
  const auth = { email: input.email.trim(), token: input.token.trim() }
  if (!auth.email || !auth.token) return { ok: false, message: 'Enter your Atlassian email and a Bitbucket API token.' }
  if (!(await canKeepSecrets(orca))) return { ok: false, message: "Orca has no key store on this system to keep a token in, so Bitbucket can't be connected." }
  const checked = await checkBitbucket(fetch, auth)
  if (!checked.ok) return { ok: false, message: checked.message }
  try {
    await orca.secrets.set('bitbucket', JSON.stringify(auth))
  } catch (error) {
    return { ok: false, message: `Bitbucket took the token, but Orca couldn't save it: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { ok: true }
}

/** The repo a folder belongs to, as git's common dir: every worktree of a repo shares it. Null outside a repo. */
async function repoId(path: string): Promise<string | null> {
  const result = await runGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (result.code !== 0) return null
  return real(result.stdout)
}

/** The key's branch names in the repo at `path`, local or on origin. */
async function keyBranches(path: string, key: string): Promise<string[]> {
  const refs = await runGit(path, ['for-each-ref', '--format=%(refname)', `refs/heads/${key}_*`, `refs/remotes/origin/${key}_*`])
  if (refs.code !== 0) return []
  // The glob also matches `<key>_x_2`, another key's branch.
  const names = refs.stdout.split('\n').map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, ''))
  return [...new Set(names.filter((name) => parseStackBranch(name)?.key === key))]
}

const hasKey = async (path: string, key: string) => (await keyBranches(path, key)).length > 0

/** Local branches whose tip the default branch has: merged with a merge commit or fast-forward. */
async function mergedBranches(path: string, defaultRef: string): Promise<Set<string>> {
  const listed = await runGit(path, ['for-each-ref', `--merged=${defaultRef}`, '--format=%(refname:lstrip=2)', 'refs/heads'])
  return new Set(listed.code === 0 ? listed.stdout.split('\n').filter(Boolean) : [])
}

/** Orca's local git projects, plus the focused folder in case it isn't one; one per repo. */
async function localRepos(orca: OrcaWorkerApi, focused: string | null) {
  const { projects } = await orca.host.call('project.list')
  const candidates = projects
    .filter((p) => p.kind === 'git' && p.hostId === 'local')
    .map((p) => ({ name: p.name, path: p.path }))
  if (focused) candidates.push({ name: basename(focused), path: focused })
  const ids = await Promise.all(candidates.map((candidate) => repoId(candidate.path)))
  const repos: { name: string; path: string; id: string }[] = []
  for (const [index, candidate] of candidates.entries()) {
    const id = ids[index]
    if (id && !repos.some((r) => r.id === id)) repos.push({ ...candidate, id })
  }
  return repos
}

/** A stack branch's ref, with what the list and the author count read from it. */
type ScannedRef = StackRef & { branch: string; position: number; remote: boolean; committedAt: number }

/**
 * The stack refs in `patterns` (local and origin's), with their tips and authors, and origin's default
 * branch: one for-each-ref.
 */
async function scanRefs(path: string, patterns: string[]): Promise<{ refs: ScannedRef[]; defaultRef: string | null; defaultTip: string }> {
  const format = '--format=%(committerdate:unix)%09%(objectname)%09%(refname)%09%(authoremail:trim)%09%(authorname)'
  const base = await resolveBase(runGit, path)
  const defaultRef = base && `refs/remotes/origin/${base}`
  const listed = await runGit(path, ['for-each-ref', format, ...patterns, ...(defaultRef ? [defaultRef] : [])])
  const lines = listed.code === 0 ? listed.stdout.split('\n').map((line) => line.split('\t')) : []
  const refs: ScannedRef[] = []
  for (const [date, tip = '', ref = '', email = '', name = ''] of lines) {
    const branch = ref.replace(/^refs\/(heads|remotes\/origin)\//, '')
    const parsed = parseStackBranch(branch)
    if (!parsed) continue
    const remote = ref.startsWith('refs/remotes/origin/')
    refs.push({ key: parsed.key, ref, tip, email, name, branch, position: parsed.position, remote, committedAt: Number(date) * 1000 })
  }
  return { refs, defaultRef, defaultTip: lines.find((l) => l[2] === defaultRef)?.[1] ?? '' }
}

/** Whether the person turned on the orcaCli setting, which lets Close out and Forget run Orca's CLI. */
async function cliAllowed(orca: OrcaWorkerApi): Promise<boolean> {
  return (await orca.settings.get('orcaCli')) === true
}

const CLI_OFF = 'Marking workspaces Completed and removing them is off. Turn it on in Settings, under Stacked PRs.'

/** Your other emails, from the setting: any of newline, comma, semicolon or space between them. */
async function otherEmails(orca: OrcaWorkerApi): Promise<string[]> {
  const setting = await orca.settings.get('emails')
  return typeof setting === 'string' ? setting.split(/[\s,;]+/).filter(Boolean) : []
}

/**
 * Who wrote `key`'s stack across Orca's local repos; null when no repo with it knows your email. `noBase`:
 * its repos with no base branch, whose commits can't be counted.
 */
async function stackAuthors(orca: OrcaWorkerApi, key: string, focusedPath: string | null): Promise<{ authors: StackAuthors | null; noBase: string[] }> {
  const repos = await localRepos(orca, focusedPath)
  const alsoMine = await otherEmails(orca)
  let authors: StackAuthors | null = null
  const noBase: string[] = []
  for (const repo of repos) {
    const { refs, defaultRef, defaultTip } = await scanRefs(repo.path, [`refs/heads/${key}_*`, `refs/remotes/origin/${key}_*`])
    const ours = refs.filter((r) => r.key === key)
    if (ours.length === 0) continue
    if (!defaultRef) {
      noBase.push(repo.name)
      continue
    }
    const counted = await countAuthors(runGit, repo.path, ours, defaultRef, defaultTip, alsoMine)
    const found = counted?.get(key)
    if (found) authors = mergeAuthors(authors, found)
  }
  return { authors, noBase }
}

/**
 * Why `mode` (Close out, or Forget) isn't yours to run on `key`'s stack, or null when it is: Close out
 * only on your stacks, Forget only on ones that aren't. Re-derived from git and the claims in storage,
 * never taken from the panel; a claim counts only on a shared stack.
 */
async function refusedFor(orca: OrcaWorkerApi, key: string, mode: 'close-out' | 'forget'): Promise<string | null> {
  const { authors, noBase } = await stackAuthors(orca, key, await focusedPath(orca))
  // Uncounted authors read as yours, which would let Close out delete a colleague's branches.
  if (noBase.length) return `No base branch found on origin for ${noBase.join(', ')}, so whose ${key} is can't be told. ${SET_BASE}`
  const stored = await orca.storage.get('claims')
  const claims = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Claims) : {}
  const owner = ownership({ key, authors }, claims)
  const names = (authors?.others ?? []).map((o) => o.name).join(', ')
  if (mode === 'forget') {
    if (owner === 'mine') return `${key} has your commits, so it's yours to close out, not forget.`
    if (owner === 'shared') return `${key} has commits by you and ${names}. Claim it as not yours on its page to forget it.`
    return null
  }
  if (owner === 'not-mine') return `${key} is ${names}'s: none of its commits are yours, so closing it out is theirs to do.`
  if (owner === 'shared') return `${key} has commits by you and ${names}. Claim it as yours on its page to close it out.`
  return null
}

/**
 * Every stack with a local branch or an Orca workspace, across Orca's local git repos, with who wrote
 * it. A key only on origin is left out: origin has every teammate's stacks. Git only, so the list shows
 * at once.
 */
async function listStacks(orca: OrcaWorkerApi): Promise<{ stacks: StackSummary[]; unmatched: string[]; noBase: string[] }> {
  const folder = await focusedFolder(orca)
  const repos = await localRepos(orca, 'path' in folder ? folder.path : null)
  type Found = { repos: Set<string>; branches: Map<string, number>; lastCommitAt: number | null; perRepo: Map<string, RepoSummary> }
  const byKey = new Map<string, Found>()
  const scanned: { repo: (typeof repos)[number]; refs: StackRef[]; defaultRef: string | null; defaultTip: string }[] = []
  for (const repo of repos) {
    const { refs, defaultRef, defaultTip } = await scanRefs(repo.path, ['refs/heads', 'refs/remotes/origin'])
    const onOrigin = new Set(refs.filter((r) => r.remote).map((r) => r.branch))
    const merged = defaultRef ? await mergedBranches(repo.path, defaultRef) : new Set<string>()
    for (const r of refs) {
      const found = byKey.get(r.key) ?? { repos: new Set<string>(), branches: new Map<string, number>(), lastCommitAt: null, perRepo: new Map() }
      found.repos.add(repo.name)
      found.branches.set(r.branch, r.position)
      if (!r.remote) found.lastCommitAt = Math.max(found.lastCommitAt ?? 0, r.committedAt)
      const own = found.perRepo.get(repo.name) ?? { repo: repo.name, branches: 0, unpushed: 0, workspaces: 0 }
      // A branch counts once, whether it's local, on origin or both.
      const counted = refs.some((o) => o !== r && o.branch === r.branch && o.remote && !r.remote)
      if (!counted) own.branches++
      if (!r.remote && !onOrigin.has(r.branch) && !merged.has(r.branch)) own.unpushed++
      found.perRepo.set(repo.name, own)
      byKey.set(r.key, found)
    }
    scanned.push({ repo, refs, defaultRef, defaultTip })
  }

  const { workspaces } = await orca.host.call('workspace.list')
  const keyOf = (branch: string | null) => (branch === null ? null : (parseStackBranch(branch)?.key ?? null))
  const local = workspaces.filter((w) => w.hostId === 'local' || w.hostId === null)
  // Each stack workspace's repo, by git's common dir, so its card can count it under that repo.
  const repoNames = new Map(repos.map((r) => [r.id, r.name]))
  for (const w of local) {
    const key = keyOf(w.branch)
    const found = key === null ? undefined : byKey.get(key)
    const name = found && existsSync(w.path) ? repoNames.get((await repoId(w.path)) ?? '') : undefined
    const own = name ? found?.perRepo.get(name) : undefined
    if (own) own.workspaces++
  }
  const focusedKey = 'id' in folder ? keyOf(local.find((w) => w.id === folder.id)?.branch ?? null) : null
  const kept = [...byKey]
    .map(([key, found]) => ({ key, found, workspaces: local.filter((w) => keyOf(w.branch) === key).length }))
    .filter(({ found, workspaces }) => found.lastCommitAt !== null || workspaces > 0)

  // Only the listed keys: origin's refs of everyone else's stacks would make the count slow and say nothing.
  const listedKeys = new Set(kept.map(({ key }) => key))
  const alsoMine = await otherEmails(orca)
  const authors = new Map<string, StackAuthors | null>()
  const unmatched: string[] = []
  const noBase: string[] = []
  const counts = await Promise.all(
    scanned.map(async ({ repo, refs, defaultRef, defaultTip }) => {
      const ours = refs.filter((r) => listedKeys.has(r.key))
      const counted = defaultRef && ours.length > 0 ? await countAuthors(runGit, repo.path, ours, defaultRef, defaultTip, alsoMine) : null
      return { repo, ours, counted, defaultRef }
    })
  )
  for (const { repo, ours, counted, defaultRef } of counts) {
    if (ours.length > 0 && !counted) (defaultRef ? unmatched : noBase).push(repo.name)
    for (const [key, found] of counted ?? []) authors.set(key, mergeAuthors(authors.get(key) ?? null, found))
  }

  const stacks = kept
    .map(({ key, found, workspaces }) => ({
      key,
      repos: [...found.repos],
      branches: [...found.branches].sort((a, b) => a[1] - b[1]).map(([name]) => name),
      workspaces,
      focused: key === focusedKey,
      lastCommitAt: found.lastCommitAt,
      authors: authors.get(key) ?? null,
      perRepo: [...found.perRepo.values()]
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
  return { stacks, unmatched, noBase }
}

/**
 * A stack's PRs across every repo with its key, counted by state, and each repo's own count; a branch with
 * no PR counts as none. Every repo is read, so one that can't be leaves the others' counts.
 */
async function stackStatus(orca: OrcaWorkerApi, key: string): Promise<StackStatus> {
  const repos: RepoStatus[] = []
  for (const repo of await stackRepos(orca, key, await focusedPath(orca))) {
    const prs = await repoPrs(orca, repo.path, key)
    if (prs.kind !== 'ok') {
      repos.push({ repo: repo.name, kind: 'unavailable', message: unreadText(repo.name, prs), reason: prs.reason, ...(prs.host && { host: prs.host }) })
      continue
    }
    const counts = { open: 0, merged: 0, declined: 0, none: 0 }
    let host: HostName | undefined
    for (const branch of await keyBranches(repo.path, key)) {
      const pr = prs.byBranch[branch]
      host ??= pr?.host
      const state = pr?.state
      if (!state) counts.none++
      else if (state === 'OPEN') counts.open++
      else if (state === 'MERGED') counts.merged++
      else counts.declined++
    }
    repos.push({ repo: repo.name, kind: 'ok', ...counts, ...(host && { host }) })
  }
  const unread = repos.find((r) => r.kind === 'unavailable')
  if (unread?.kind === 'unavailable') {
    const { repo: _, ...why } = unread
    return { ...why, repos }
  }
  const totals = { open: 0, merged: 0, declined: 0, none: 0 }
  let host: HostName | undefined
  for (const r of repos) {
    if (r.kind !== 'ok') continue
    totals.open += r.open
    totals.merged += r.merged
    totals.declined += r.declined
    totals.none += r.none
    host ??= r.host
  }
  return { kind: 'ok', ...totals, ...(host && { host }), repos }
}

/**
 * Every local repo that has the key's branches: Orca's git projects, plus the focused folder's repo in
 * case it isn't one. A ticket's stack can carry on across repos, so close out reads all of them.
 */
async function stackRepos(orca: OrcaWorkerApi, key: string, focused: string | null) {
  const repos = await localRepos(orca, focused)
  const hasIt = await Promise.all(repos.map((repo) => hasKey(repo.path, key)))
  return repos.filter((_, index) => hasIt[index])
}

/** A folder to run a stack's git in, and the Orca workspace there if there is one. */
type Place = { path: string; id: string | null }
/** A place in one of the stack's repos: that repo's name, and every repo with the key. */
type Home = Place & { repo: string; repos: string[] }
type Refusal = { refused: string }

const focusedPath = async (orca: OrcaWorkerApi) => {
  const folder = await focusedFolder(orca)
  return 'path' in folder ? folder.path : null
}

/** The local Orca workspace whose folder is `path`, if any. */
async function workspaceAt(orca: OrcaWorkerApi, path: string): Promise<string | null> {
  const { workspaces } = await orca.host.call('workspace.list')
  const target = real(path)
  return workspaces.find((w) => (w.hostId === 'local' || w.hostId === null) && real(w.path) === target)?.id ?? null
}

/**
 * Where a stack is read: the repo named `name`, else the focused folder's when it has the key, else the
 * first of Orca's repos that does; in the focused folder when it's that repo. The cards show one repo;
 * Close out reads every one. A name is a request: one no repo with the key has, or two repos share, is
 * refused rather than guessed.
 */
async function stackHome(orca: OrcaWorkerApi, key: string, name?: string): Promise<Home | Refusal> {
  const folder = await focusedFolder(orca)
  const focused = 'path' in folder ? folder : null
  const repos = await stackRepos(orca, key, focused?.path ?? null)
  const focusedId = focused ? await repoId(focused.path) : null
  const named = repos.filter((r) => r.name === name)
  if (named.length > 1) return { refused: `Two repos are named ${name}; rename one in Orca to tell them apart.` }
  const repo = name === undefined ? (repos.find((r) => r.id === focusedId) ?? repos[0]) : named[0]
  if (!repo) return { refused: name === undefined ? `No local repo has ${key}'s branches.` : `${name} has no ${key} branches.` }

  const where = { repo: repo.name, repos: repos.map((r) => r.name) }
  if (focused && repo.id === focusedId) return { ...focused, ...where }
  return { path: repo.path, id: await workspaceAt(orca, repo.path), ...where }
}

/**
 * A worktree of the stack's repo with one of its branches checked out, the stack's home first. Git won't
 * check out a branch that another worktree has.
 */
async function stackWorktree(orca: OrcaWorkerApi, key: string, repo?: string): Promise<Home | Refusal> {
  const home = await stackHome(orca, key, repo)
  if ('refused' in home) return home
  const { byBranch } = await worktrees(runGit, home.path)
  const onKey = [...byBranch]
    .filter(([branch, path]) => parseStackBranch(branch)?.key === key && existsSync(path))
    .map(([, path]) => path)
  const homePath = real(home.path)
  const path = onKey.find((p) => p === homePath) ?? onKey[0]
  if (!path) return { refused: `No worktree has a ${key} branch checked out; check one out in a workspace first.` }
  return { ...home, path, id: path === homePath && home.id ? home.id : await workspaceAt(orca, path) }
}

/** Where Restack, Update and the fixes run: with none of its branches checked out, in the stack's home, where they check none out either. */
async function workPlace(orca: OrcaWorkerApi, key: string, repo?: string): Promise<Home | Refusal> {
  const place = await stackWorktree(orca, key, repo)
  return 'refused' in place ? stackHome(orca, key, repo) : place
}

/** Whether a terminal is still there. One in a workspace that's gone isn't. */
async function isTerminalOpen(orca: OrcaWorkerApi, { workspaceId, terminalId }: Terminal): Promise<boolean> {
  try {
    const { terminals, truncated } = await orca.host.call('terminal.list', { workspaceId })
    return truncated || terminals.some((t) => t.id === terminalId)
  } catch {
    const { workspaces, truncated } = await orca.host.call('workspace.list')
    return truncated || workspaces.some((w) => w.id === workspaceId)
  }
}

/** Puts right what a run that was cut off left (move.ts), and removes the folders a repo's stacks don't need any more (aside.ts). It never stops what it's done before. */
async function tidyUp(orca: OrcaWorkerApi, path: string, closed?: string): Promise<void> {
  try {
    await finishMoves(runGit, path)
    await tidy(runGit, path, async (terminal) => terminal.terminalId !== closed && isTerminalOpen(orca, terminal))
  } catch (error) {
    orca.log(`tidy ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** A workspace of the repo for a terminal: the stack's home, or else any. */
async function terminalPlace(orca: OrcaWorkerApi, home: Place): Promise<string | null> {
  if (home.id) return home.id
  const repo = await repoId(home.path)
  const { workspaces } = await orca.host.call('workspace.list')
  for (const w of workspaces) if ((w.hostId === 'local' || w.hostId === null) && existsSync(w.path) && (await repoId(w.path)) === repo) return w.id
  return null
}

/** Why a repo's PRs couldn't be read, as one sentence. */
function unreadText(repo: string, prs: Extract<StackPrs, { kind: 'unavailable' }>): string {
  if (prs.reason === 'no-host') return `${repo} isn't on ${KNOWN_HOSTS}.`
  if (prs.reason === 'cli-missing') return `gh isn't installed, so ${repo}'s PRs can't be read.`
  if (prs.reason === 'signed-out') return `Bitbucket isn't connected, so ${repo}'s PRs can't be read.`
  if (prs.reason === 'rejected') return `Bitbucket rejected the saved token, so ${repo}'s PRs can't be read.`
  return `Couldn't read ${repo}'s PRs${prs.message ? `: ${prs.message}` : '.'}`
}

/**
 * What closing out the focused workspace's stack would do, across every repo with its key. With
 * `fetch` (the check the panel runs), each repo is fetched first (`fetch --prune` changes no branch)
 * and each step is posted to the panel as it goes. A failed step is reported, not fatal: a repo that
 * couldn't be fetched is planned as of its last fetch.
 */
async function closeOut(orca: OrcaWorkerApi, key: string, fetch: boolean, mode: 'close-out' | 'forget' = 'close-out'): Promise<CloseOutCheck> {
  const forget = mode === 'forget'
  const steps: CheckStep[] = []
  const report = (step: CheckStep) => {
    const index = steps.findIndex((s) => s.id === step.id)
    if (index === -1) steps.push(step)
    else steps[index] = step
    if (fetch) orca.panels.post('closeout.progress', step)
  }
  const cli = await cliAllowed(orca)
  const refusal = await refusedFor(orca, key, mode)
  if (refusal) return { view: { kind: 'not-yours', message: refusal }, steps, cli }
  const find = { id: 'repos', label: `Find repos with ${key}` }
  report({ ...find, state: 'running' })
  const repos = await stackRepos(orca, key, await focusedPath(orca))
  if (!repos.length) {
    report({ ...find, state: 'failed', message: `No local repo has ${key}'s branches.` })
    return { view: { kind: 'no-stack' }, steps, cli }
  }
  report({ ...find, state: 'done' })
  const fetches = fetch ? repos.map((r) => ({ id: `fetch:${r.name}`, label: `Fetch ${r.name}` })) : []
  const prsStep = { id: 'prs', label: 'Read PRs' }
  const workspacesStep = { id: 'workspaces', label: "Find the stack's workspaces" }
  const cliStep = { id: 'cli', label: 'Check the orca CLI' }
  // Forget reads no PRs: it never touches origin, so nothing depends on them.
  for (const step of [...fetches, ...(forget ? [] : [prsStep]), workspacesStep, ...(cli ? [cliStep] : [])]) report({ ...step, state: 'waiting' })

  // Every repo fetches at once, and the PRs are read meanwhile: the PR host doesn't need the fetch.
  const fetching = Promise.all(
    fetches.map(async (step, index) => {
      report({ ...step, state: 'running' })
      const fetched = await fetchOrigin(runGit, repos[index].path)
      if (fetched.ok) report({ ...step, state: 'done' })
      else report({ ...step, state: 'failed', message: `${fetched.message} Planned as of its last fetch.` })
    })
  )
  if (!forget) report({ ...prsStep, state: 'running' })
  const allPrs = forget ? [] : await Promise.all(repos.map((repo) => repoPrs(orca, repo.path, key)))
  await fetching
  const unread = allPrs.flatMap((prs, index) => (prs.kind === 'ok' ? [] : [unreadText(repos[index].name, prs)]))
  const facts = await Promise.all(
    repos.map((repo, index) => {
      const prs = allPrs[index]
      return gatherRepo(runGit, { name: repo.name, path: repo.path, key, prs: prs?.kind === 'ok' ? prs.byBranch : null })
    })
  )
  const byRepo = new Map<string, RepoFacts>()
  for (const [index, repo] of repos.entries()) if (facts[index].branches.length) byRepo.set(repo.id, facts[index])
  if (unread.length) report({ ...prsStep, state: 'failed', message: unread.join(' ') })
  else if (!forget) report({ ...prsStep, state: 'done' })

  report({ ...workspacesStep, state: 'running' })
  const workspaceFacts = await stackWorkspaces(orca, key, byRepo)
  report({ ...workspacesStep, state: 'done' })

  if (cli) {
    report({ ...cliStep, state: 'running' })
    if (findOrcaCli(process.env)) report({ ...cliStep, state: 'done' })
    else report({ ...cliStep, state: 'failed', message: forget ? "Can't find it, so workspaces can't be removed." : "Can't find it, so workspaces can't be marked Completed." })
  }

  const planned = forget ? planForget(key, [...byRepo.values()], workspaceFacts) : planCloseOut(key, [...byRepo.values()], workspaceFacts)
  const view = planned.kind === 'plan' && !cli ? { ...planned, workspaces: [] } : planned
  const failed = steps.filter((s) => s.state === 'failed')
  orca.log(`${forget ? 'forget' : 'close out'} ${key}${fetch ? ' (checked)' : ''}: ${view.kind}${failed.length ? ` failed ${JSON.stringify(failed)}` : ''}`)
  return { view, steps, cli }
}

/** The key's local Orca workspaces in `byRepo`'s repos (by git common dir). */
async function stackWorkspaces(orca: OrcaWorkerApi, key: string, byRepo: Map<string, RepoFacts>): Promise<WorkspaceFacts[]> {
  const { workspaces } = await orca.host.call('workspace.list')
  const onKey = workspaces.filter((w) => w.branch !== null && w.hostId === 'local' && parseStackBranch(w.branch)?.key === key)
  const facts: WorkspaceFacts[] = []
  for (const w of onKey) {
    const id = await repoId(w.path)
    const repo = id ? byRepo.get(id) : undefined
    if (!repo) continue
    const status = await runGit(w.path, ['status', '--porcelain'])
    facts.push({
      id: w.id,
      path: w.path,
      folder: real(w.path),
      branch: w.branch!,
      repo: repo.name,
      main: real(w.path) === repo.mainPath,
      dirty: status.stdout !== ''
    })
  }
  return facts
}

const HOLD_REFUSAL: Record<HoldReason, string> = {
  uncommitted: 'it has uncommitted changes',
  'outside-orca': "it's a worktree Orca doesn't list",
  'no-default': 'no base branch was found on origin to move it to'
}

/**
 * Moves one checkout off its stack branch, so Close out can delete the branch. The panel's plan is only
 * a request: this re-reads the repo and the key's workspaces and plans again, so only a clean main folder
 * or Orca workspace still on one of the key's branches moves. A workspace can be removed instead of
 * detached; it's checked clean here first, since Orca runs its archive script before git's own check.
 */
async function releaseCheckout(
  orca: OrcaWorkerApi,
  { key, repo: repoName, path, how, mode }: { key: string; repo: string; path: string; how: 'detach' | 'remove'; mode?: 'forget' }
): Promise<CliResult> {
  const refuse = (message: string): CliResult => ({ ok: false, message })
  if (how === 'remove' && !(await cliAllowed(orca))) return refuse(CLI_OFF)
  const refusal = await refusedFor(orca, key, mode ?? 'close-out')
  if (refusal) return refuse(refusal)
  const repos = await stackRepos(orca, key, await focusedPath(orca))
  const repo = repos.find((r) => r.name === repoName)
  if (!repo) return refuse(`${repoName} has no ${key} branches.`)
  const facts = await gatherRepo(runGit, { name: repo.name, path: repo.path, key, prs: null })
  const workspaces = await stackWorkspaces(orca, key, new Map([[repo.id, facts]]))
  const release = planReleases(key, facts, workspaces).find((r) => r.path === real(path))
  // Not on one of the key's branches any more: already moved.
  if (!release) return { ok: true }
  if (release.action === 'keep') return refuse(`${release.branch} stays checked out in ${path}: ${HOLD_REFUSAL[release.reason]}.`)
  if (how === 'remove') return removeCheckout(orca, release, workspaces)
  if (release.main) {
    // Bring the local default branch up to origin's first, so the folder lands on current code, not
    // whatever it last had. Git refuses anything but a fast-forward, so local commits stay; then it's
    // switched to as it is.
    const ref = `refs/heads/${release.to}`
    const forwarded = await runGit(release.path, ['fetch', '-q', '.', `refs/remotes/origin/${release.to}:${ref}`])
    if (forwarded.code !== 0) orca.log(`release ${release.path}: ${release.to} not fast-forwarded: ${forwarded.stderr}`)
  }
  const args = release.main ? ['switch', '-q', release.to] : ['switch', '-q', '--detach', release.to]
  const switched = await runGit(release.path, args)
  orca.log(`release ${release.path} off ${release.branch} to ${release.to}: ${switched.code === 0 ? 'ok' : switched.stderr}`)
  return switched.code === 0 ? { ok: true } : refuse(switched.stderr || `git ${args.join(' ')} failed.`)
}

/** Removes a released workspace through the orca CLI, by the path Orca lists it under. Never the main folder. */
async function removeCheckout(orca: OrcaWorkerApi, release: ReleasePlan, workspaces: WorkspaceFacts[]): Promise<CliResult> {
  if (release.main) return { ok: false, message: `${release.path} is the repo's main folder: it's switched back, never removed.` }
  const workspace = workspaces.find((w) => w.folder === release.path)
  if (!workspace) return { ok: false, message: `No workspace on ${release.branch} at ${release.path}.` }
  const bin = findOrcaCli(process.env)
  if (!bin) return { ok: false, message: "Can't find the orca CLI." }
  const result = await removeWorkspace(runFile, bin, workspace.path)
  orca.log(`remove ${workspace.path} (${release.branch}): ${JSON.stringify(result)}`)
  return result
}

/**
 * Marks the workspace at `path` Completed, once it's shown to be a local workspace on the stack's key:
 * the path comes from the panel, so it's checked against Orca's list, not trusted.
 */
async function completeWorkspace(orca: OrcaWorkerApi, key: string, path: string): Promise<CliResult> {
  if (!(await cliAllowed(orca))) return { ok: false, message: CLI_OFF }
  const refusal = await refusedFor(orca, key, 'close-out')
  if (refusal) return { ok: false, message: refusal }
  const { workspaces } = await orca.host.call('workspace.list')
  const onStack = workspaces.some(
    (w) => w.path === path && w.hostId === 'local' && w.branch !== null && parseStackBranch(w.branch)?.key === key
  )
  if (!onStack) return { ok: false, message: `No workspace on ${key} at ${path}.` }
  const bin = findOrcaCli(process.env)
  if (!bin) return { ok: false, message: "Can't find the orca CLI." }
  const result = await markCompleted(runFile, bin, path)
  orca.log(`complete ${path}: ${JSON.stringify(result)}`)
  return result
}

/**
 * Deletes one copy of a branch. The panel's plan is only a request: this re-reads the repo and its PRs
 * and applies the same rules, so a copy is deleted only if Close out would still delete it, at the tip
 * the panel saw, and (on origin) with no open PR into it.
 */
async function deleteCopy(orca: OrcaWorkerApi, { key, repo: repoName, branch, side, tip, optIn, anyway, mode }: DeleteCopy): Promise<DeleteResult> {
  const refuse = (message: string): DeleteResult => ({ ok: false, message })
  if (mode === 'forget' && side === 'origin') return refuse("Forget never deletes origin's copy.")
  const refusal = await refusedFor(orca, key, mode ?? 'close-out')
  if (refusal) return refuse(refusal)
  const repos = await stackRepos(orca, key, await focusedPath(orca))
  const repo = repos.find((r) => r.name === repoName)
  if (!repo || parseStackBranch(branch)?.key !== key) return refuse(`${branch} isn't part of ${key} in ${repoName}.`)
  if (mode === 'forget') return forgetCopy(orca, repo.path, key, branch, tip, anyway === true)

  const prs = await repoPrs(orca, repo.path, key)
  if (prs.kind !== 'ok') return refuse(`Couldn't read ${repoName}'s PRs, so nothing was deleted.`)
  const facts = await gatherRepo(runGit, { name: repo.name, path: repo.path, key, prs: prs.byBranch })
  const plan = planCloseOut(key, [facts], [])
  if (plan.kind !== 'plan') {
    const word = plan.reason === 'unfinished' && plan.host ? DECLINED_WORD[plan.host] : 'declined'
    return refuse(`${repoName} has a PR that isn't merged or ${word} any more; check again.`)
  }
  const branchPlan = plan.branches.find((b) => b.branch === branch)
  const copy = branchPlan ? branchPlan[side] : { action: 'gone' as const }
  if (copy.action === 'gone') return { ok: true, restore: null }
  if (copy.action === 'skip') return refuse(`${branch}'s ${side} copy isn't Close out's to delete.`)
  // Delete anyway: only a local copy still kept for commits the PR didn't merge, at the tip shown.
  const deletesAnyway = anyway === true && side === 'local' && copy.action === 'keep' && copy.reason === 'not-in-pr'
  if (copy.action === 'keep' && !deletesAnyway) return refuse(`${branch} is kept (${copy.reason}); check again.`)
  const word = branchPlan?.pr ? DECLINED_WORD[branchPlan.pr.host] : 'declined'
  if (copy.action === 'opt-in' && !optIn) return refuse(`${branch}'s PR was ${word}; tick it to delete it.`)
  if (copy.tip !== tip) return refuse(`${branch} changed since the check, so it was kept; check again.`)

  let result: DeleteResult
  if (side === 'local') {
    result = await deleteLocal(runGit, repo.path, branch, tip)
  } else {
    const host = await repoHost(orca, repo.path)
    if (!hasHost(host)) {
      return refuse(`Can't check for PRs into ${branch} (${whyNoHost(host)}), so it was kept.`)
    }
    const into = await host.openInto(branch)
    if (!into.ok) return refuse(`Can't ask ${host.name} about PRs into ${branch}, so it was kept: ${into.message}`)
    if (into.ids.length) return refuse(`${into.ids.map((id) => `PR #${id}`).join(', ')} still targets ${branch}, so it was kept.`)
    result = await deleteOrigin(runGit, repo.path, branch, tip)
  }
  orca.log(`delete ${side} ${branch} in ${repoName} at ${tip}: ${JSON.stringify(result)}`)
  return result
}

/**
 * Forget's delete of one local copy, re-checked against Forget's plan as Close out's is against its own:
 * deleted when origin has all of it; kept for commits origin lacks unless `anyway`; only at the tip shown.
 */
async function forgetCopy(orca: OrcaWorkerApi, path: string, key: string, branch: string, tip: string, anyway: boolean): Promise<DeleteResult> {
  const facts = await gatherRepo(runGit, { name: '', path, key, prs: null })
  const plan = planForget(key, [facts], [])
  const copy = plan.kind === 'plan' ? plan.branches.find((b) => b.branch === branch)?.local : undefined
  if (!copy || copy.action === 'gone') return { ok: true, restore: null }
  const deletesAnyway = anyway && copy.action === 'keep' && copy.reason === 'not-on-origin'
  if (copy.action === 'keep' && !deletesAnyway) return { ok: false, message: `${branch} is kept (${copy.reason}); check again.` }
  if (copy.action !== 'delete' && copy.action !== 'keep') return { ok: false, message: `${branch} isn't Forget's to delete.` }
  if (copy.tip !== tip) return { ok: false, message: `${branch} changed since the check, so it was kept; check again.` }
  const result = await deleteLocal(runGit, path, branch, tip)
  orca.log(`forget local ${branch} at ${tip}: ${JSON.stringify(result)}`)
  return result
}

/** The prompt Claude Code gets: the exact rebases to redo, and the rules it works within. With no `current`, it's in a folder of its own. */
export function resolvePrompt(redo: Extract<RestackResult, { kind: 'conflict' }>['redo']): string {
  const isAside = redo.current === null
  const command = (s: RebaseStep) =>
    s.upstream ? `git rebase --onto ${s.onto} ${s.upstream} ${s.branch}` : `git rebase ${s.onto} ${s.branch}`
  return [
    `A stacked-branch rebase in this repository stopped on a conflict, and the stacked-prs plugin aborted it, so the repo is clean.`,
    ...(isAside ? [`You're in a temporary worktree of it, made for this. Stay in it: other folders of the repo are someone's work.`] : []),
    `Stack, bottom to top: ${redo.branches.join(' → ')}. Each must end up on the one below.`,
    ``,
    `Redo these rebases in order, resolving conflicts as you go. Each moves only that branch's own commits:`,
    ...redo.steps.map((s, i) => `${i + 1}. ${command(s)}`),
    ``,
    `For each conflict, keep the intent of both sides, then git add the files and git rebase --continue before the next step.`,
    `When all of them finish, git checkout ${isAside ? '--detach' : redo.current}, and show git log --oneline --graph for ${redo.branches.join(' ')} so I can see each branch sits on the one below.`,
    ``,
    `Rules: never push, never force anything, and don't touch branches outside this stack. If a conflict's right resolution isn't clear, stop and ask me instead of guessing. If you need to give up, run git rebase --abort.`
  ].join('\n')
}

/** Single-quotes `text` for a POSIX shell: everything literal, newlines included. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * On a conflict, start Claude Code in a new terminal to redo and resolve it: in the workspace the stack is checked out in, where
 * you can see and edit what it does, or else in a folder of its own.
 * The prompt goes on its command line: Orca's agent.launch types it in "once the agent is ready"
 * and gave up on Claude Code 2.1.332 (`agent_launch_terminal_not_running_agent`), leaving it idle.
 */
async function handToAgent(orca: OrcaWorkerApi, place: Place, result: Extract<RestackResult, { kind: 'conflict' }>, claude: string): Promise<RestackResult> {
  const isAside = result.redo.current === null
  const workspaceId = isAside ? await terminalPlace(orca, place) : place.id
  if (!workspaceId) return { ...result, agentError: `No Orca workspace at ${place.path} to start Claude Code in.` }
  const { branches } = result.redo
  const inTheWay = isAside ? null : await whyNotHere(place.path, branches)
  if (inTheWay) return { ...result, agentError: inTheWay }
  // Its rebases name local branches.
  const stack = await discoverStack(runGit, place.path, parseStackBranch(branches[0])!.key)
  if (stack.kind === 'stack') await makeLocal(runGit, place.path, stack.entries.filter((e) => !e.inDefault))
  const start = async (folder?: string) => {
    const { terminalId } = await orca.host.call('terminal.create', {
      workspaceId,
      title: 'Claude Code: resolve stack',
      command: `${folder ? `cd ${shellQuote(folder)} && ` : ''}${shellQuote(claude)} ${shellQuote(resolvePrompt(result.redo))}`
    })
    return { terminalId, workspaceId }
  }
  try {
    const agent: HandedOver = isAside ? await startAside(place.path, branches, start) : { ...(await start()), branches }
    for (const branch of branches) orca.panels.post('stack.progress', { branch, phase: 'resolving' })
    return { ...result, agent }
  } catch (error) {
    return { ...result, agentError: error instanceof Error ? error.message : String(error) }
  }
}

/** What keeps Claude Code from redoing the rebases in a workspace: git rebases no branch that another one has, and nothing over uncommitted changes. */
async function whyNotHere(path: string, branches: string[]): Promise<string | null> {
  const stack = await discoverStack(runGit, path)
  const elsewhere = stack.kind === 'stack' ? stack.entries.find((e) => e.worktree && branches.includes(e.branch)) : undefined
  if (elsewhere) return `${elsewhere.branch} is also open in ${elsewhere.worktree}. Close that workspace or switch its branch, so Claude Code can rebase it.`
  return (await checkWorkingTree(runGit, path))?.detail ?? null
}

/** Starts Claude Code in a folder of its own. */
async function startAside(repo: string, branches: string[], start: (folder: string) => Promise<Terminal>): Promise<HandedOver> {
  const { key } = parseStackBranch(branches[0])!
  let terminal: Terminal | undefined
  const folder = await inClaudeFolder(runGit, repo, key, `refs/heads/${branches[0]}`, async (at) => (terminal = await start(at)))
  return { ...terminal!, branches, folder }
}

/** Orca's state for the agent in a terminal: what the panel missed while another workspace was focused. */
async function agentState(orca: OrcaWorkerApi, workspaceId: string, terminalId: string) {
  try {
    const { agents } = await orca.host.call('agents.list', { workspaceId })
    return agents.find((a) => a.terminalId === terminalId)?.state
  } catch {
    // An Orca before host API 1.10 refuses workspaceId: the panel goes by git and events, as before.
    return undefined
  }
}

type Rebase = (place: Place, prs: PrsView) => Promise<RestackResult>

/** The conflicts setting: offer Claude Code and wait for a yes (the default), start it at once, or never. */
type ConflictMode = 'ask' | 'auto' | 'never'

async function conflictMode(orca: OrcaWorkerApi): Promise<ConflictMode> {
  const setting = await orca.settings.get('conflicts')
  return setting === 'auto' || setting === 'never' ? setting : 'ask'
}

/** What a conflict gets from Claude Code under `mode`: started, offered, or why it isn't. */
async function withClaude(orca: OrcaWorkerApi, place: Place, result: RestackResult, mode: ConflictMode): Promise<RestackResult> {
  if (result.kind !== 'conflict') return result
  if (mode === 'never') return { ...result, claude: 'off' }
  const claude = await findClaude(process.env)
  if (!claude) return { ...result, claude: 'missing' }
  return mode === 'auto' ? handToAgent(orca, place, result, claude) : { ...result, claude: 'available' }
}

/** Why nothing else can run while Claude Code's folder for the stack is there, or null. */
async function leftBehind(orca: OrcaWorkerApi, path: string, key: string): Promise<Extract<RestackResult, { kind: 'refused' }> | null> {
  await tidyUp(orca, path)
  const folder = await claudeFolder(runGit, path, key)
  if (!folder) return null
  const terminal = await terminalOf(runGit, folder)
  if (terminal && (await isTerminalOpen(orca, terminal))) {
    return { kind: 'refused', reason: 'claude-there', detail: `Claude Code still has ${key} in its terminal. Close that first.` }
  }
  return { kind: 'refused', reason: 'left-halfway', detail: `Claude Code left ${key} halfway, in ${folder}.` }
}

/**
 * Runs Restack or Update where one of the stack's branches is checked out, or else aside. The PRs let
 * Restack tell a branch that skips another repo's number from one whose parent is gone, and Update
 * spot a squash-merged parent.
 */
async function rebaseStack(orca: OrcaWorkerApi, key: string, repo: string | undefined, name: string, rebase: Rebase, mode?: ConflictMode): Promise<RestackResult> {
  const place = await workPlace(orca, key, repo)
  if ('refused' in place) return { kind: 'refused', reason: 'no-stack', detail: place.refused }
  const left = await leftBehind(orca, place.path, key)
  if (left) return left
  try {
    const rebased = await rebase(place, await repoPrs(orca, place.path, key))
    const result = await withClaude(orca, place, rebased, mode ?? (await conflictMode(orca)))
    orca.log(`${name} ${key} in ${place.path}: ${result.kind} ${JSON.stringify(result)}`)
    return result
  } catch (error) {
    orca.log(`${name} ${key} in ${place.path}: threw ${error instanceof Error ? error.stack : String(error)}`)
    throw error
  }
}

const progress = (orca: OrcaWorkerApi) => (event: ProgressEvent) => orca.panels.post('stack.progress', event)

const restackStack = (orca: OrcaWorkerApi, key: string, repo?: string, mode?: ConflictMode) =>
  rebaseStack(orca, key, repo, 'restack', (place, prs) => restack(runGit, place.path, progress(orca), prs, key), mode)

const updateStack = (orca: OrcaWorkerApi, key: string, repo?: string, mode?: ConflictMode) =>
  rebaseStack(orca, key, repo, 'update', (place, prs) => updateFromDefault(runGit, place.path, prs, progress(orca), key), mode)

async function fetchStack(orca: OrcaWorkerApi, key?: string, repo?: string): Promise<{ ok: true } | { ok: false; message: string }> {
  // No key yet: the first look at a workspace fetches before its stack is read. No folder, nothing to fetch.
  const home = key === undefined ? await focusedFolder(orca) : await stackHome(orca, key, repo)
  if ('refused' in home) return { ok: false, message: home.refused }
  if (!('path' in home)) return { ok: true }
  const result = await fetchOrigin(runGit, home.path)
  if (!result.ok) orca.log(`fetch ${home.path}: ${result.message}`)
  return result
}

/** Push moves refs, not HEAD, so it runs in the stack's home wherever HEAD is. */
async function pushStack(orca: OrcaWorkerApi, key: string, repo: string | undefined, anyway: boolean, overwrite: boolean): Promise<PushResult> {
  const home = await stackHome(orca, key, repo)
  if ('refused' in home) return { pushed: [], failed: [] }
  try {
    const result = await push(runGit, home.path, progress(orca), { checkBase: !anyway, overwrite, key })
    const stale = result.staleBase ? ` stale base ${JSON.stringify(result.staleBase)}` : ''
    const held = result.held ? ` held ${JSON.stringify(result.held)}` : ''
    const merged = result.mergedInto ? ` merged into parent ${JSON.stringify(result.mergedInto)}` : ''
    orca.log(
      `push ${key} in ${home.path}${overwrite ? ' (overwrite)' : ''}: pushed ${JSON.stringify(result.pushed)} failed ${JSON.stringify(result.failed)}${stale}${held}${merged}`
    )
    return result
  } catch (error) {
    orca.log(`push ${key} in ${home.path}: threw ${error instanceof Error ? error.stack : String(error)}`)
    throw error
  }
}

const FIXES: Record<Fix, (git: typeof runGit, repo: string, branch: string, prs: PrsView | null) => Promise<FixResult>> = {
  'keep-merge': keepMerge,
  'undo-merge': undoMerge,
  'fold-merge': foldMerge,
  'take-origin': takeOrigin
}

async function fixStack(orca: OrcaWorkerApi, key: string, repo: string | undefined, branch: string, fix: Fix): Promise<FixResult> {
  if (parseStackBranch(branch)?.key !== key) return { ok: false, message: `${branch} isn't part of ${key}.` }
  const place = await workPlace(orca, key, repo)
  if ('refused' in place) return { ok: false, message: place.refused }
  const left = await leftBehind(orca, place.path, key)
  if (left) return { ok: false, message: left.detail }
  try {
    // Fold acts on a PR's state, so it gets the PRs fresh from the host, not the panel's.
    const prs = fix === 'fold-merge' ? await repoPrs(orca, place.path, key) : null
    const result = await FIXES[fix](runGit, place.path, branch, prs)
    orca.log(`${fix} ${branch} in ${place.path}: ${JSON.stringify(result)}`)
    return result
  } catch (error) {
    orca.log(`${fix} ${branch} in ${place.path}: threw ${error instanceof Error ? error.stack : String(error)}`)
    throw error
  }
}

/** Retargets `branch`'s PR to its parent, re-deriving everything from git and the PR host. */
async function retargetBranch(orca: OrcaWorkerApi, key: string, repo: string | undefined, branch: string): Promise<RetargetResult> {
  const refuse = (message: string): RetargetResult => ({ ok: false, message })
  const home = await stackHome(orca, key, repo)
  if ('refused' in home) return refuse(home.refused)
  const stack = await discoverStack(runGit, home.path, key)
  if (stack.kind !== 'stack') return refuse('This branch is not part of a stack.')
  const entry = stack.entries.find((e) => e.branch === branch)
  if (!entry) return refuse(`${branch} is not part of this stack.`)
  if (!entry.parent) return refuse(`No parent is known for ${branch}.`)
  // A host can only target a branch it has: the default branch always is; a stack branch must be pushed.
  const parentEntry = stack.entries.find((e) => e.branch === entry.parent)
  if (parentEntry && !parentEntry.onOrigin) return refuse(`${entry.parent} isn't on origin yet; push it first.`)

  const host = await repoHost(orca, home.path)
  if (!hasHost(host)) {
    const why = host.reason === 'no-host' ? `This repo's origin is not on ${KNOWN_HOSTS}.` : `Can't retarget: ${whyNoHost(host)}.`
    return refuse(why)
  }
  const prs = await readStackPrs(host, key)
  if (prs.kind !== 'ok') return refuse(prs.message ?? `${host.name} lookup failed.`)
  const pr = prs.byBranch[branch]
  if (!pr) return refuse(`No PR for ${branch}.`)
  if (pr.state !== 'OPEN') return refuse(`PR #${pr.id} is ${pr.state === 'MERGED' ? 'merged' : DECLINED_WORD[pr.host]}, not open.`)
  if (pr.destination === entry.parent) return refuse(`PR #${pr.id} already targets ${entry.parent}.`)

  const result = await host.retarget(pr.id, entry.parent)
  orca.log(`retarget PR #${pr.id} (${branch}): ${pr.destination} → ${entry.parent}: ${JSON.stringify(result)}`)
  return result.ok ? { ok: true, id: pr.id, destination: result.destination } : result
}

export default function activate(orca: OrcaWorkerApi): void {
  // `orca plugin dev request` sends null when given no data.
  orca.panels.handle('stack.get', (input) => (input?.key === undefined ? focusedStack(orca) : keyedStack(orca, input.key, input.repo)))
  orca.panels.handle('git.mark', ({ workspaceId }) => workspaceMark(orca, workspaceId))
  orca.panels.handle('stacks.list', () => listStacks(orca))
  orca.panels.handle('stacks.status', ({ key }) => stackStatus(orca, key))
  orca.panels.handle('prs.get', ({ key, repo }) => stackPrs(orca, key, repo))
  orca.panels.handle('closeout.plan', async ({ key }) => {
    const result = await closeOut(orca, key, false)
    return result.view
  })
  orca.panels.handle('closeout.check', ({ key, mode }) => closeOut(orca, key, true, mode ?? 'close-out'))
  orca.panels.handle('pace.wait', ({ ms }) => new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(ms, 0), 5000))))
  orca.panels.handle('closeout.complete', ({ key, path }) => completeWorkspace(orca, key, path))
  orca.panels.handle('closeout.release', (input) => releaseCheckout(orca, input))
  orca.panels.handle('closeout.delete', (input) => deleteCopy(orca, input))
  orca.panels.handle('stack.restack', ({ key, repo }) => restackStack(orca, key, repo))
  orca.panels.handle('stack.push', ({ key, repo, anyway, overwrite }) => pushStack(orca, key, repo, anyway, overwrite ?? false))
  orca.panels.handle('stack.fix', ({ key, repo, branch, fix }) => fixStack(orca, key, repo, branch, fix))
  orca.panels.handle('stack.update', ({ key, repo }) => updateStack(orca, key, repo))
  // The person said yes to Claude Code: redo the rebase from git and hand its conflict over.
  orca.panels.handle('agent.resolve', ({ key, repo, action }) => (action === 'update' ? updateStack : restackStack)(orca, key, repo, 'auto'))
  // `orca plugin dev request` sends null when given no data.
  orca.panels.handle('stack.fetch', (input) => fetchStack(orca, input?.key, input?.repo))
  orca.panels.handle('pr.retarget', ({ key, repo, branch }) => retargetBranch(orca, key, repo, branch))
  orca.panels.handle('agent.focus', ({ terminalId }) => orca.host.call('terminal.focus', { terminalId }))
  orca.panels.handle('agent.close', async ({ terminalId, key, repo }) => {
    // Already closed by hand is fine too.
    const closed = await orca.host.call('terminal.close', { terminalId }).then(() => true, () => false)
    const home = key ? await stackHome(orca, key, repo) : null
    if (home && 'path' in home) await tidyUp(orca, home.path, terminalId)
    return { closed }
  })
  orca.panels.handle('agent.giveUp', async ({ key, repo }) => {
    const home = await stackHome(orca, key, repo)
    if ('refused' in home) return { message: home.refused }
    const left = await leftBehind(orca, home.path, key)
    if (left?.reason === 'claude-there') return { message: left.detail }
    await giveUp(runGit, home.path, key)
    orca.log(`gave up what Claude Code left of ${key} in ${home.path}`)
    return { message: null }
  })
  orca.panels.handle('agent.alive', async ({ key, repo, terminalId, workspaceId }) => {
    const place = workspaceId ? { id: workspaceId } : await stackWorktree(orca, key, repo)
    if ('refused' in place || !place.id) return { alive: true }
    const { terminals, truncated } = await orca.host.call('terminal.list', { workspaceId: place.id })
    // A truncated list that lacks it might still have it: don't call it gone.
    const alive = truncated || terminals.some((t) => t.id === terminalId)
    const state = alive ? await agentState(orca, place.id, terminalId) : undefined
    return state ? { alive, state } : { alive }
  })
  orca.panels.handle('bitbucket.connect', (input) => connectBitbucket(orca, input))
  orca.panels.handle('bitbucket.status', () => bitbucketStatus(orca))
  orca.panels.handle('bitbucket.disconnect', async () => {
    await orca.secrets.delete('bitbucket')
    return { ok: true as const }
  })
  orca.panels.handle('repo.clean', async ({ key, repo }) => {
    const home = await stackHome(orca, key, repo)
    const aside = 'refused' in home ? null : await claudeFolder(runGit, home.path, key)
    const place = aside ? { path: aside } : await stackWorktree(orca, key, repo)
    // No folder to look at: never call it clean.
    if ('refused' in place) return { clean: false }
    return { clean: (await checkWorkingTree(runGit, place.path)) === null }
  })
}
