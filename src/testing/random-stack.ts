// A stack on a throwaway repo that you, a teammate and the plugin do random things to. It keeps its own account of what you
// made, and `check` compares that with git: nothing of yours may be lost, whatever the order.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runGit, type Git } from '../stack'
import { makeFixture } from './fixture'
import type { Random } from './random'

/** A commit: each adds a file of its own. */
export type Work = { file: string; text: string }
/** Something you haven't committed. `staged` is what's in the index, when that has it. */
export type Unsaved = Work & { staged?: string }
export type Workspace = { path: string; branch: string; unsaved: Unsaved[] }
export type Branch = {
  name: string
  /** What you committed on it, oldest first. */
  work: Work[]
  /** What a teammate pushed to origin's copy, until you take it. */
  theirs: Work[]
  /** In develop on origin. */
  isLanded?: true
  /** Its PR merged, as it was at `tip`, into the branch below instead of develop. */
  merged?: { into: string; tip: string }
}

export const KEY = 'PROJ-1'
const LATEST = 'refs/remotes/origin/develop'

export class Broken extends Error {}
export function expect(isSo: boolean, rule: string): asserts isSo {
  if (!isSo) throw new Broken(rule)
}

export type World = Awaited<ReturnType<typeof makeWorld>>

export async function makeWorld(random: Random) {
  const f = makeFixture()
  const root = dirname(f.repo)
  const origin = join(root, 'origin.git')
  const teammate = join(root, 'teammate')
  let second = Math.floor(Date.now() / 1000) - 1_000_000
  let made = 0

  /** Git as a person runs it, at this run's own time. */
  const attempt = (path: string, ...args: string[]) => {
    const date = `@${second} +0000`
    return runGit(path, args, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_EDITOR: 'true' })
  }
  const git = async (path: string, ...args: string[]) => {
    const { code, stdout, stderr } = await attempt(path, ...args)
    if (code !== 0) throw new Error(`git ${args.join(' ')}: ${stderr || stdout}`)
    return stdout
  }

  const world = {
    repo: f.repo,
    origin,
    teammate,
    /** The stack, lowest first. */
    branches: [] as Branch[],
    workspaces: [{ path: f.repo, branch: 'develop', unsaved: [] }] as Workspace[],
    /** Files that a branch may have or not: you dropped their commit, or the branch they were on, from below it. */
    unsure: new Set<string>(),
    /** Every commit has a file of its own, so a rebase conflicts only once you dropped one, or amended one that's in develop. */
    canConflict: false,
    /** What happened, to read when it breaks. */
    log: [] as string[],
    attempt,
    git,
    nextSecond: () => void second++,
    newWork: (): Work => ({ file: `w${++made}`, text: `w${made}` }),
    cleanup: f.cleanup
  }
  await git(root, 'clone', '-q', origin, teammate)
  await git(teammate, 'config', 'user.email', 'teammate@example.com')
  await git(teammate, 'config', 'user.name', 'teammate')
  const main = world.workspaces[0]
  for (let n = 1; n <= 2 + random.below(3); n++) {
    const branch: Branch = { name: `${KEY}_${n}`, work: [], theirs: [] }
    world.branches.push(branch)
    await git(f.repo, 'switch', '-q', '-c', branch.name)
    main.branch = branch.name
    for (let i = random.below(2); i >= 0; i--) await commit(world, main, random)
  }
  if (random.chance(0.8)) await git(f.repo, 'push', '-q', '-u', 'origin', ...world.branches.map(({ name }) => name))
  return world
}

/** Commits as people do, and as scripts do: several called "wip" in one second. */
export async function commit(world: World, { path, branch }: Workspace, random: Random) {
  const work = world.newWork()
  const message = random.chance(0.5) ? 'wip' : `add ${work.file}`
  const isSameSecond = random.chance(0.5)
  if (!isSameSecond) world.nextSecond()
  writeFileSync(join(path, work.file), work.text)
  await world.git(path, 'add', work.file)
  await world.git(path, 'commit', '-q', '-m', message, '--', work.file)
  branchOf(world, branch)!.work.push(work)
  world.log.push(`you commit ${work.file} on ${branch}, as "${message}"${isSameSecond ? ' in the same second' : ''}`)
}

export const branchOf = (world: World, name: string) => world.branches.find((branch) => branch.name === name)
/** The ones still to merge. */
export const openBranches = (world: World) => world.branches.filter(({ isLanded }) => !isLanded)

export const branchTips = (world: World) => world.git(world.repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')

const blobOf = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex')
/** The blob of each file at a commit. */
export async function filesAt(world: World, ref: string, repo = world.repo): Promise<Map<string, string>> {
  const listed = await world.git(repo, 'ls-tree', '-r', '--format=%(objectname) %(path)', ref)
  return new Map(listed.split('\n').map((line) => [line.slice(41), line.slice(0, 40)]))
}
const has = (files: Map<string, string>, { file, text }: Work) => files.get(file) === blobOf(text)

/** What has to be so after every step. */
export async function check(world: World): Promise<void> {
  for (const { name, work, theirs } of world.branches) {
    const files = await filesAt(world, `refs/heads/${name}`)
    for (const mine of work) expect(has(files, mine), `${name} lost your ${mine.file}`)
    if (!theirs.length) continue
    const onOrigin = await filesAt(world, `refs/heads/${name}`, world.origin)
    for (const one of theirs) expect(has(onOrigin, one), `origin's ${name} lost your teammate's ${one.file}`)
  }
  for (const workspace of world.workspaces) await checkWorkspace(world, workspace)
  const worktrees = (await world.git(world.repo, 'worktree', 'list', '--porcelain')).match(/^worktree /gm)!.length
  expect(worktrees === world.workspaces.length, 'a temporary folder was left behind')
  // Killed before it made its folder, a run leaves the empty place for it, which git ignores and the next run takes away.
  const place = join(world.repo, '.claude', 'worktrees', 'stacked-prs')
  const inPlace = existsSync(place) ? readdirSync(place) : []
  expect(inPlace.every((name) => name === '.gitignore'), `${inPlace} was left behind in ${place}`)
  expect(!existsSync(join(world.repo, '.git', 'stacked-prs-moves')), 'the note of a move was left behind')
}

async function checkWorkspace(world: World, { path, branch, unsaved }: Workspace) {
  const where = path.slice(dirname(world.repo).length + 1)
  expect((await world.git(path, 'branch', '--show-current')) === branch, `${where} is no longer on ${branch}`)
  for (const { file, text, staged } of unsaved) {
    expect(existsSync(join(path, file)) && readFileSync(join(path, file), 'utf8') === text, `${where} lost your unsaved ${file}`)
    if (staged !== undefined) expect((await world.attempt(path, 'show', `:${file}`)).stdout === staged, `${where} lost your staged ${file}`)
  }
  const changed = (await world.git(path, '-c', 'core.quotePath=false', 'status', '--porcelain', '--no-renames')).split('\n').filter(Boolean)
  const names = changed.map((line) => line.trim().replace(/^\S+ +/, '')).sort()
  const expected = unsaved.map(({ file }) => file).sort()
  expect(names.join() === expected.join(), `${where} has changes that aren't yours: ${changed.join(', ')}`)
}

/** What has to be so once a Restack or an Update says it's done: each branch has all of the ones below it, and nothing old. */
export async function checkStacked(world: World, { isOnLatest }: { isOnLatest: boolean }): Promise<void> {
  const latest = await filesAt(world, LATEST)
  // One you dropped everything from has nothing to merge, so it's passed over like a merged one.
  const open = openBranches(world).filter(({ work }) => work.length)
  const below: Work[] = []
  const allowed = new Set(world.branches.filter(({ isLanded }) => isLanded).flatMap(({ work }) => work.map(({ file }) => file)))
  for (const [i, { name, work }] of open.entries()) {
    below.push(...work)
    for (const { file } of work) allowed.add(file)
    const files = await filesAt(world, `refs/heads/${name}`)
    for (const one of below) expect(has(files, one), `${name} lacks ${one.file} of a branch below it`)
    for (const file of files.keys()) {
      const isKnown = !/^w\d/.test(file) || allowed.has(file) || latest.has(file) || world.unsure.has(file)
      expect(isKnown, `${name} has ${file}, which isn't in it or below it`)
    }
    const parent = i ? `refs/heads/${open[i - 1].name}` : LATEST
    const isOnParent = (await world.attempt(world.repo, 'merge-base', '--is-ancestor', parent, `refs/heads/${name}`)).code === 0
    if (i || isOnLatest) expect(isOnParent, `${name} isn't on ${parent}`)
  }
}

/** Before this command of a Restack or an Update, the plugin only reads. */
const startsWriting = (args: string[]) => args.includes('worktree') && args.includes('add')

/** Git for the plugin that does `act` right before the `nth` command it runs, counted from the first one or from where it starts writing. */
export function gitWith(act: () => Promise<void>, nth: number, { isWriting }: { isWriting: boolean }): Git {
  let seen = 0
  return async (...call) => {
    if (seen || !isWriting || startsWriting(call[1])) seen++
    if (seen === nth) await act()
    return runGit(...call)
  }
}

/** Git for a plugin that's killed at the `nth` command from where it starts writing: nothing it runs after that happens. */
export function gitKilledAt(nth: number): Git {
  let seen = 0
  return async (...call) => {
    if (seen || startsWriting(call[1])) seen++
    if (seen >= nth) throw new Error('killed')
    return runGit(...call)
  }
}

/** Takes unsaved changes of `workspace` away, as `git restore` and deleting a file do. */
export async function throwAway(world: World, workspace: Workspace) {
  await world.git(workspace.path, 'reset', '-q', '--hard')
  for (const { file } of workspace.unsaved) {
    const isTracked = (await world.attempt(workspace.path, 'ls-files', '--error-unmatch', file)).code === 0
    if (!isTracked) rmSync(join(workspace.path, file), { force: true })
  }
  workspace.unsaved = []
}
