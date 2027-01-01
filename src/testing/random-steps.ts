// What happens to the random stack (random-stack.ts): each step is you, a teammate or the plugin doing one thing. A step that
// can't be done as things stand does nothing, so any of them can be left out of a run that broke.
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tidy } from '../aside'
import { finishMoves } from '../move'
import type { PrsView } from '../protocol'
import { fetchOrigin, foldMerge, keepMerge, push, restack, takeOrigin, undoMerge, updateFromDefault, type RestackResult } from '../restack'
import { runGit, type Git } from '../stack'
import { branchOf, branchTips, check, checkStacked, commit, expect, gitKilledAt, gitWith, KEY, makeWorld, openBranches, throwAway, type Branch, type Workspace, type World } from './random-stack'
import { randomFrom, shrink, type Random } from './random'

type Act = (world: World, random: Random) => Promise<unknown>

/** A workspace that's open on a branch you still work on. */
const openWorkspace = (world: World, random: Random, isFine = (_: Workspace) => true): Workspace | undefined =>
  random.pick(world.workspaces.filter((one) => branchOf(world, one.branch) && !branchOf(world, one.branch)!.isLanded && isFine(one)))
const isClean = ({ unsaved }: Workspace) => !unsaved.length
/** Whether your newest commit on the branch is its tip, so that amending or dropping the tip is about that one. */
async function hasYoursOnTop(world: World, { path, branch }: Workspace): Promise<boolean> {
  const { work } = branchOf(world, branch)!
  if (!work.length) return false
  return (await world.git(path, 'show', '--name-only', '--format=', 'HEAD')).split('\n').includes(work.at(-1)!.file)
}
/** As far as your clone knows. */
async function isPushed(world: World, { name }: Branch): Promise<boolean> {
  const { code, stdout } = await world.attempt(world.repo, 'rev-parse', `refs/heads/${name}`, `refs/remotes/origin/${name}`)
  const [yours, origins] = stdout.split('\n')
  return code === 0 && yours === origins
}
const tipOf = (world: World, name: string) => world.git(world.repo, 'rev-parse', `refs/heads/${name}`)
const isOnOrigin = async (world: World, { name }: Branch) => (await world.attempt(world.origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)).code === 0

async function amend(world: World, { path, branch, unsaved }: Workspace) {
  const last = branchOf(world, branch)!.work.at(-1)!
  if (unsaved.some(({ file }) => file === last.file)) return
  world.nextSecond()
  last.text += '+'
  writeFileSync(join(path, last.file), last.text)
  await world.git(path, 'commit', '-q', '--amend', '--no-edit', '--', last.file)
  world.log.push(`you amend ${last.file} on ${branch}`)
}

async function switchTo(world: World, workspace: Workspace, to: string): Promise<boolean> {
  if ((await world.attempt(workspace.path, 'switch', '-q', to)).code !== 0) return false
  world.log.push(`you switch from ${workspace.branch} to ${to}`)
  workspace.branch = to
  return true
}

const YOU: Record<string, Act> = {
  commit: async (world, random) => {
    const workspace = openWorkspace(world, random)
    if (workspace) await commit(world, workspace, random)
  },
  amend: async (world, random) => {
    const workspace = openWorkspace(world, random)
    if (workspace && (await hasYoursOnTop(world, workspace))) await amend(world, workspace)
  },
  /** What a stack is for: it leaves the branches above something to be restacked on. */
  'fix a lower branch': async (world, random) => {
    const branch = random.pick(openBranches(world).slice(0, -1))
    if (!branch) return
    const there = world.workspaces.find((workspace) => workspace.branch === branch.name)
    const workspace = there ?? random.pick(world.workspaces)
    if (!there && !(await switchTo(world, workspace, branch.name))) return
    if (random.chance(0.5) && (await hasYoursOnTop(world, workspace))) await amend(world, workspace)
    else await commit(world, workspace, random)
  },
  'drop the last commit': async (world, random) => {
    const workspace = openWorkspace(world, random, isClean)
    if (!workspace || !(await hasYoursOnTop(world, workspace))) return
    const { file } = branchOf(world, workspace.branch)!.work.pop()!
    world.unsure.add(file)
    world.canConflict = true
    await world.git(workspace.path, 'reset', '-q', '--hard', 'HEAD~1')
    world.log.push(`you drop ${file} from ${workspace.branch}`)
  },
  'edit a file': async (world, random) => {
    const workspace = random.pick(world.workspaces)
    const file = random.pick(['base', `note${random.below(3)}`, random.pick(world.branches).work.at(-1)?.file ?? 'base'])
    const before = workspace.unsaved.find((one) => one.file === file)
    const text = `unsaved ${before ? `${before.text} more` : file}`
    writeFileSync(join(workspace.path, file), text)
    const unsaved = before ?? { file, text }
    unsaved.text = text
    if (!before) workspace.unsaved.push(unsaved)
    if (random.chance(0.4)) {
      await world.git(workspace.path, 'add', file)
      unsaved.staged = text
    }
    world.log.push(`you edit ${file} on ${workspace.branch}${unsaved.staged === text ? ' and stage it' : ''}`)
  },
  'throw your edits away': async (world, random) => {
    const workspace = random.pick(world.workspaces)
    if (isClean(workspace)) return
    await throwAway(world, workspace)
    world.log.push(`you throw your edits on ${workspace.branch} away`)
  },
  'switch branch': async (world, random) => {
    const workspace = random.pick(world.workspaces)
    const taken = world.workspaces.map(({ branch }) => branch)
    const free = ['develop', ...world.branches.map(({ name }) => name)].filter((name) => !taken.includes(name))
    if (free.length) await switchTo(world, workspace, random.pick(free))
  },
  'open a workspace': async (world, random) => {
    const taken = world.workspaces.map(({ branch }) => branch)
    const branch = random.pick(world.branches.filter(({ name }) => !taken.includes(name)))
    if (!branch || world.workspaces.length > 2) return
    const path = join(dirname(world.repo), `workspace-${branch.name}-${world.log.length}`)
    await world.git(world.repo, 'worktree', 'add', '-q', path, branch.name)
    world.workspaces.push({ path, branch: branch.name, unsaved: [] })
    world.log.push(`you open a workspace on ${branch.name}`)
  },
  'close a workspace': async (world, random) => {
    const workspace = random.pick(world.workspaces.slice(1).filter(isClean))
    if (!workspace) return
    await world.git(world.repo, 'worktree', 'remove', workspace.path)
    world.workspaces.splice(world.workspaces.indexOf(workspace), 1)
    world.log.push(`you close the workspace on ${workspace.branch}`)
  },
  'rebase by hand': async (world, random) => {
    const workspace = openWorkspace(world, random, isClean)
    if (!workspace) return
    const open = openBranches(world)
    const parent = open[open.indexOf(branchOf(world, workspace.branch)!) - 1]?.name ?? 'origin/develop'
    world.nextSecond()
    const isDone = (await world.attempt(workspace.path, 'rebase', '-q', parent)).code === 0
    if (!isDone) await world.git(workspace.path, 'rebase', '--abort')
    world.log.push(`you rebase ${workspace.branch} on ${parent}${isDone ? '' : ', and give up on a conflict'}`)
  },
  'delete a branch': async (world, random) => {
    const taken = world.workspaces.map(({ branch }) => branch)
    const branch = random.pick(openBranches(world).filter(({ name, theirs }) => !theirs.length && !taken.includes(name)))
    if (!branch || openBranches(world).length < 3) return
    // The branch above may be built on it, and then it keeps these commits.
    for (const { file } of branch.work) world.unsure.add(file)
    world.canConflict = true
    await world.git(world.repo, 'branch', '-q', '-D', branch.name)
    if (await isOnOrigin(world, branch)) await world.git(world.repo, 'push', '-q', 'origin', '--delete', branch.name)
    world.branches.splice(world.branches.indexOf(branch), 1)
    world.log.push(`you delete ${branch.name}`)
  },
  'push by hand': async (world, random) => {
    const branch = random.pick(openBranches(world).filter(({ theirs }) => !theirs.length))
    if (!branch) return
    await world.git(world.repo, 'push', '-q', '--force', 'origin', branch.name)
    world.log.push(`you force-push ${branch.name}`)
  }
}

/** Runs git in the teammate's own clone, on a branch as origin has it. */
async function asTeammate(world: World, branch: string, change: (git: (...args: string[]) => Promise<string>) => Promise<unknown>) {
  const git = (...args: string[]) => world.git(world.teammate, ...args)
  world.nextSecond()
  await git('fetch', '-q', '--prune', 'origin')
  await git('switch', '-q', '--detach', `origin/${branch}`)
  await change(git)
  await git('push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
}
const deleteOnOrigin = (world: World, branch: Branch) => world.git(world.origin, 'update-ref', '-d', `refs/heads/${branch.name}`)

const TEAMMATE: Record<string, Act> = {
  'develop moves on': async (world) => {
    const file = `d${world.log.length}`
    await asTeammate(world, 'develop', async (git) => {
      writeFileSync(join(world.teammate, file), file)
      await git('add', file)
      await git('commit', '-q', '-m', file)
    })
    world.log.push('develop moves on')
  },
  'a teammate pushes': async (world, random) => {
    const branch = random.pick(openBranches(world).filter(({ merged }) => !merged))
    if (!branch || !(await isOnOrigin(world, branch))) return
    const work = world.newWork()
    await asTeammate(world, branch.name, async (git) => {
      writeFileSync(join(world.teammate, work.file), work.text)
      await git('add', work.file)
      await git('commit', '-q', '-m', random.chance(0.5) ? 'wip' : work.file)
    })
    branch.theirs.push(work)
    world.log.push(`a teammate pushes ${work.file} to ${branch.name}`)
  },
  'the lowest PR is merged': async (world, random) => {
    const [branch] = openBranches(world)
    if (!branch || branch.theirs.length || branch.merged || !branch.work.length || !(await isOnOrigin(world, branch)) || !(await isPushed(world, branch))) return
    const isSquash = random.chance(0.5)
    await asTeammate(world, 'develop', async (git) => {
      if (!isSquash) return git('merge', '-q', '--no-ff', '-m', `Merged in ${branch.name}`, `origin/${branch.name}`)
      await git('merge', '-q', '--squash', `origin/${branch.name}`)
      return git('commit', '-q', '-m', `${branch.name} (squashed)`)
    })
    const isDeleted = random.chance(0.7)
    if (isDeleted) await deleteOnOrigin(world, branch)
    branch.isLanded = true
    // A PR that merged into it comes along, unless you did more on that branch.
    for (const along of world.branches.filter(({ merged }) => merged?.into === branch.name)) {
      if (along.merged!.tip === (await tipOf(world, along.name))) along.isLanded = true
      // What you amended is in develop as it was, so the two versions can meet in a rebase.
      else world.canConflict = true
      delete along.merged
    }
    world.log.push(`${branch.name}'s PR is ${isSquash ? 'squashed' : 'merged'} into develop${isDeleted ? ' and deleted on origin' : ''}`)
  },
  'a PR is merged into the branch below': async (world, random) => {
    const open = openBranches(world)
    const at = 1 + random.below(open.length - 1)
    const [below, branch] = [open[at - 1], open[at]]
    if (!below || !branch || [below, branch].some(({ theirs, merged }) => theirs.length || merged)) return
    for (const one of [below, branch]) if (!(await isOnOrigin(world, one)) || !(await isPushed(world, one))) return
    await asTeammate(world, below.name, (git) => git('merge', '-q', '--no-ff', '-m', `Merged in ${branch.name}`, `origin/${branch.name}`))
    await deleteOnOrigin(world, branch)
    branch.merged = { into: below.name, tip: await tipOf(world, branch.name) }
    world.log.push(`${branch.name}'s PR is merged into ${below.name}`)
  }
}

const prsOf = (world: World): PrsView =>
  ({
    kind: 'ok',
    byBranch: Object.fromEntries(
      world.branches.flatMap(({ name, isLanded, merged }) => {
        if (!isLanded && !merged) return []
        return [[name, { id: 1, state: 'MERGED', destination: merged?.into ?? 'develop' }]]
      })
    )
  }) as PrsView

const tell = (result: RestackResult) =>
  result.kind === 'done' ? `done${result.moved.length ? `: ${result.moved.join(', ')}` : ', nothing to move'}` : `${result.kind}: ${result.detail}`

/** A Restack or an Update, left alone or not: you can do something meanwhile, or the plugin can be killed. */
async function rebaseWith(world: World, random: Random, isUpdate: boolean) {
  const name = isUpdate ? 'Update' : 'Restack'
  const run = (git: Git, path: string) =>
    isUpdate ? updateFromDefault(git, path, prsOf(world), undefined, KEY) : restack(git, path, undefined, prsOf(world), KEY)
  const { path } = random.pick(world.workspaces)
  const before = await branchTips(world)
  const how = random.pick(['alone', 'killed', 'meanwhile'])

  if (how === 'killed') {
    const nth = 1 + random.below(60)
    const result = await run(gitKilledAt(nth), path).catch((error) => {
      if (error.message !== 'killed') throw error
    })
    world.log.push(`${name} is ${result ? tell(result) : `killed at the git command ${nth} after it starts writing`}`)
    // What the next read of the stack does first.
    await finishMoves(runGit, world.repo)
    await tidy(runGit, world.repo, async () => false)
    const isMoved = (await branchTips(world)) !== before
    if (isMoved) await checkStacked(world, { isOnLatest: isUpdate })
    return
  }
  if (how === 'meanwhile') {
    world.log.push(`${name} starts`)
    const act = async () => void (await YOU[random.pick(['commit', 'amend', 'edit a file'])](world, random))
    const isWriting = random.chance(0.7)
    const result = await run(gitWith(act, 1 + random.below(isWriting ? 40 : 90), { isWriting }), path)
    world.log.push(`${name} is ${tell(result)}`)
    return
  }

  const result = await run(runGit, path)
  world.log.push(`${name} is ${tell(result)}`)
  if (result.kind !== 'done') {
    expect((await branchTips(world)) === before, `${name} moved a branch, though it says "${tell(result)}"`)
    const isExplained = result.kind === 'conflict' ? world.canConflict : !['changed', 'git-failed', 'fetch-failed', 'no-stack', 'no-default'].includes(result.reason)
    expect(isExplained, `${name} stopped for nothing of yours: "${tell(result)}"`)
    return
  }
  await checkStacked(world, { isOnLatest: isUpdate })
  const after = await branchTips(world)
  const again = await restack(runGit, path, undefined, prsOf(world), KEY)
  expect(again.kind === 'done' && !again.moved.length && (await branchTips(world)) === after, `a Restack right after moves something: "${tell(again)}"`)
}

/** `branch` left the stack: the one below it has its commits. */
function leaveStack(world: World, branch: Branch, below: Branch) {
  below.work.push(...branch.work)
  world.branches.splice(world.branches.indexOf(branch), 1)
  for (const workspace of world.workspaces) if (workspace.branch === branch.name) workspace.branch = below.name
}

const PLUGIN: Record<string, Act> = {
  Restack: (world, random) => rebaseWith(world, random, false),
  Update: (world, random) => rebaseWith(world, random, true),
  Push: async (world, random) => {
    const result = await push(runGit, random.pick(world.workspaces).path, undefined, { checkBase: true, key: KEY })
    const held = Object.keys(result).filter((key) => key !== 'pushed' && key !== 'failed')
    world.log.push(`Push sends ${result.pushed.join(', ') || 'nothing'}${held.length ? ` (${held})` : ''}`)
    expect(!result.failed.length, `a push failed: ${result.failed[0]?.message}`)
    for (const name of result.pushed) expect(await isPushed(world, branchOf(world, name)!), `${name} isn't on origin after a Push`)
  },
  Refresh: async (world) => {
    await fetchOrigin(runGit, world.repo)
    world.log.push('the panel fetches')
  },
  "take origin's commits": async (world, random) => {
    const branch = random.pick(world.branches.filter(({ theirs }) => theirs.length))
    if (!branch || world.branches.some(({ merged }) => merged?.into === branch.name)) return
    const result = await takeOrigin(runGit, random.pick(world.workspaces).path, branch.name)
    world.log.push(`taking origin's ${branch.name}: ${result.ok ? 'done' : result.message}`)
    if (result.ok) branch.work.push(...branch.theirs.splice(0))
  },
  'solve a PR merged into the branch below': async (world, random) => {
    const branch = world.branches.find(({ merged }) => merged)
    const below = branch && branchOf(world, branch.merged!.into)
    if (!branch || !below) return
    const how = random.pick(['keep', 'undo', 'fold'])
    const { path } = random.pick(world.workspaces)
    const fix = { keep: keepMerge, undo: undoMerge, fold: (git: Git, repo: string, name: string) => foldMerge(git, repo, name, prsOf(world)) }
    const result = await fix[how as keyof typeof fix](runGit, path, branch.name)
    world.log.push(`${how} ${branch.name}'s merge into ${below.name}: ${result.ok ? 'done' : result.message}`)
    if (!result.ok) return
    if (how === 'undo') delete branch.merged
    else leaveStack(world, branch, below)
  }
}

/** So that there's mostly something to restack, and nothing in its way. */
const MORE_OFTEN = {
  'fix a lower branch': 7,
  'throw your edits away': 4,
  'open a workspace': 1,
  Restack: 6,
  Update: 4,
  Push: 4,
  'the lowest PR is merged': 3,
  'a PR is merged into the branch below': 2,
  'solve a PR merged into the branch below': 4,
  "take origin's commits": 2
}
const ACTS = { ...YOU, ...TEAMMATE, ...PLUGIN }

/** `seed` picks the details of what it does. */
export type Step = { does: string; seed: number }
export type Broke = { rule: string; log: string[] }

/** The steps of run `seed`. */
export function stepsOf(seed: number, count: number): Step[] {
  const random = randomFrom(seed)
  const names = [...Object.keys(ACTS), ...Object.entries(MORE_OFTEN).flatMap(([name, times]) => Array<string>(times).fill(name))]
  return Array.from({ length: count }, () => ({ does: random.pick(names), seed: random.below(1e6) }))
}

/** Plays `steps` on the stack that `seed` makes, and says what broke, if anything did. */
export async function play(seed: number, steps: Step[]): Promise<Broke | null> {
  const world = await makeWorld(randomFrom(seed))
  try {
    for (const { does, seed } of steps) {
      const { length } = world.log
      await ACTS[does](world, randomFrom(seed))
      if (world.log.length > length) await check(world)
    }
    return null
  } catch (error) {
    return { rule: error instanceof Error ? error.message : String(error), log: world.log }
  } finally {
    world.cleanup()
  }
}

/** The same run with only the steps it needs to break: what to read, and what to replay it with. */
export async function explain(seed: number, steps: Step[], broke: Broke, tries: number): Promise<string> {
  let last = broke
  // Any other break along the way is a different story.
  const kind = (rule: string) => rule.replace(/\b(w\d+|PROJ-1_\d|[0-9a-f]{7,40}|workspace-\S+|repo)\b/g, '…')
  const fewest = await shrink(steps, async (fewer) => {
    const again = await play(seed, fewer)
    if (!again || kind(again.rule) !== kind(broke.rule)) return false
    last = again
    return true
  }, tries)
  const replay = `${seed}/${fewest.map(({ does, seed }) => `${does}:${seed}`).join('/')}`
  return [last.rule, ...last.log.map((line) => `  ${line}`), `Play it again: npm run test:random -- --replay "${replay}"`].join('\n')
}

/** Reads what `explain` ends with. */
export function readReplay(replay: string): [seed: number, steps: Step[]] {
  const [seed, ...steps] = replay.split('/')
  return [Number(seed), steps.map((step) => ({ does: step.slice(0, step.lastIndexOf(':')), seed: Number(step.slice(step.lastIndexOf(':') + 1)) }))]
}
