// Stacks with none of their branches checked out, on real git: rebased in a folder of their own, which leaves yours alone.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { claudeFolder, giveUp, inClaudeFolder, tidy } from './aside'
import { keepMerge, push, restack, takeOrigin, updateFromDefault, type ProgressEvent } from './restack'
import { discoverStack, runGit, type Git } from './stack'
import { changeOnOrigin, makeFixture, makeStack, mergeOnOrigin, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const KEY = 'PROJ-1'
const tip = (ref: string) => f.git('rev-parse', ref)
const tips = () => f.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')
const sitsOn = (below: string, branch: string) => f.git('merge-base', below, branch) === tip(below)
const folders = () => f.git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length
const silent = () => {}

/** PROJ-1's `_1` has a commit `_2` lacks, develop is checked out, and there's work in the folder that isn't committed. */
function asideStack(count = 3) {
  f = makeFixture()
  makeStack(f, KEY, count)
  f.git('checkout', '-q', `${KEY}_1`)
  f.commit('fix')
  f.git('checkout', '-q', 'develop')
  writeFileSync(join(f.repo, 'base'), 'half-written')
  writeFileSync(join(f.repo, 'notes.txt'), 'mine')
}

/** `_1` and `_2` change the same file. */
function clashing() {
  f = makeFixture()
  makeStack(f, KEY, 2)
  f.git('checkout', '-q', `${KEY}_1`)
  writeFileSync(join(f.repo, `${KEY}-2`), 'from _1')
  f.git('add', '-A')
  f.git('commit', '-q', '-m', 'clash')
  f.git('checkout', '-q', 'develop')
}

function expectUntouched() {
  assert.equal(f.git('branch', '--show-current'), 'develop')
  assert.equal(readFileSync(join(f.repo, 'base'), 'utf8'), 'half-written')
  assert.equal(f.git('status', '--porcelain'), 'M base\n?? notes.txt', 'nothing new in the folder, and nothing gone')
  assert.ok(!existsSync(join(f.repo, '.claude')), 'its folder is gone')
  assert.equal(folders(), 1)
}

test('Restack moves the branches, and leaves your folder as it was', async () => {
  asideStack()
  const steps: ProgressEvent[] = []
  const result = await restack(runGit, f.repo, (step) => steps.push(step), null, KEY)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'] })
  assert.ok(sitsOn('PROJ-1_1', 'PROJ-1_2') && sitsOn('PROJ-1_2', 'PROJ-1_3'))
  assert.deepEqual(steps.map(({ branch, phase }) => `${branch} ${phase}`), ['PROJ-1_2 rebasing', 'PROJ-1_2 rebased', 'PROJ-1_3 rebasing', 'PROJ-1_3 rebased'])
  expectUntouched()
})

test('nothing moves before all of it went well, and git status stays quiet meanwhile', async () => {
  asideStack()
  const before = tips()
  const seen: string[] = []
  await restack(runGit, f.repo, ({ phase }) => void (phase === 'rebased' && seen.push(tips(), f.git('status', '--porcelain'))), null, KEY)
  assert.deepEqual(seen, [before, 'M base\n?? notes.txt', before, 'M base\n?? notes.txt'])
})

test('Update lands it on the latest develop, and Push sends it', async () => {
  asideStack()
  f.git('stash', '-q', '-u')
  changeOnOrigin(f, 'develop', () => f.commit('news'))
  f.git('stash', 'pop', '-q')
  const result = await updateFromDefault(runGit, f.repo, null, silent, KEY)
  assert.deepEqual(result, { kind: 'done', moved: ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3'], dropped: [] })
  assert.ok(sitsOn('refs/remotes/origin/develop', 'PROJ-1_1') && sitsOn('PROJ-1_2', 'PROJ-1_3'))
  expectUntouched()
  const pushed = await push(runGit, f.repo, silent, { checkBase: true, key: KEY })
  assert.deepEqual(pushed.pushed, ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3'])
})

test('branches that are only on origin get a local copy when they move', async () => {
  asideStack()
  f.git('push', '-q', 'origin', 'PROJ-1_1')
  f.git('branch', '-q', '-D', 'PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3')
  assert.deepEqual(await restack(runGit, f.repo, silent, null, KEY), { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'] })
  assert.ok(sitsOn('origin/PROJ-1_1', 'PROJ-1_2') && sitsOn('PROJ-1_2', 'PROJ-1_3'))
  assert.equal(f.git('rev-parse', '--abbrev-ref', 'PROJ-1_2@{upstream}'), 'origin/PROJ-1_2')
  assert.equal(f.git('branch', '--list', 'PROJ-1_1'), '', "one that didn't move doesn't")
})

test('what the repo does to files as it checks them out is no conflict, and its own ways to merge count', async () => {
  f = makeFixture()
  f.git('config', 'core.autocrlf', 'false')
  const add = (message: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(f.repo, name), text)
    f.git('add', '-A')
    f.git('commit', '-q', '-m', message)
  }
  // Committed with its line endings, before the attribute said not to: a fresh checkout of it looks edited.
  add('start', { 'crlf.txt': 'a\r\nb\r\n', log: 'base\n' })
  add('attributes', { '.gitattributes': 'log merge=union\n' })
  writeFileSync(join(f.repo, '.git', 'info', 'attributes'), '*.txt text\n')
  f.git('push', '-q', 'origin', 'develop')
  f.git('checkout', '-q', '-b', 'PROJ-1_1')
  add('one', { log: 'base\none\n' })
  f.git('checkout', '-q', '-b', 'PROJ-1_2', 'develop')
  add('two', { log: 'base\ntwo\n' })
  f.git('checkout', '-q', 'develop')
  const result = await restack(runGit, f.repo, silent, null, KEY)
  assert.equal(result.kind, 'done', JSON.stringify(result))
  assert.equal(f.git('show', 'PROJ-1_2:log'), 'base\none\ntwo')
})

test('git stopping for anything but a conflict is not handed over as one', async () => {
  asideStack()
  const before = tips()
  // It can't make a commit without a name for it.
  f.git('config', 'user.name', '')
  const result = await restack(runGit, f.repo, silent, null, KEY)
  assert.equal(result.kind === 'refused' && result.reason, 'git-failed')
  assert.match(result.kind === 'refused' ? result.detail : '', /Git couldn't rebase PROJ-1_2: .*empty ident name/s)
  assert.equal(tips(), before)
})

test('a conflict leaves every branch and folder as it was', async () => {
  clashing()
  const before = tips()
  const result = await restack(runGit, f.repo, silent, null, KEY)
  assert.equal(result.kind, 'conflict')
  assert.equal(result.kind === 'conflict' && result.redo.current, null)
  assert.equal(tips(), before)
  assert.equal(folders(), 1)
  assert.equal(f.git('status', '--porcelain'), '')
})

test("it doesn't run the repo's hooks, or move branches through rebase.updateRefs", async () => {
  asideStack()
  f.git('config', 'rebase.updateRefs', 'true')
  const hook = join(f.repo, '.git', 'hooks', 'post-checkout')
  writeFileSync(hook, `#!/bin/sh\ntouch "${join(f.repo, '..', 'hook-ran')}"\n`, { mode: 0o755 })
  assert.equal((await restack(runGit, f.repo, silent, null, KEY)).kind, 'done')
  assert.ok(!existsSync(join(f.repo, '..', 'hook-ran')))
})

test('it waits for a rebase of yours on one of its branches', async () => {
  clashing()
  const path = f.worktree('PROJ-1_2')
  assert.notEqual((await runGit(path, ['rebase', 'PROJ-1_1'])).code, 0)
  const result = await restack(runGit, f.repo, silent, null, KEY)
  assert.equal(result.kind === 'refused' && result.reason, 'rebase-in-progress')
  const fix = await takeOrigin(runGit, f.repo, 'PROJ-1_2')
  assert.match(fix.ok ? '' : fix.message, /in progress/)
})

test('the merge fixes work, whatever is in your folder', async () => {
  f = makeFixture()
  makeStack(f, KEY, 3)
  f.git('checkout', '-q', 'develop')
  mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1', { deleteSource: false })
  writeFileSync(join(f.repo, 'base'), 'half-written')
  const kept = await keepMerge(runGit, f.repo, 'PROJ-1_2')
  assert.ok(kept.ok, JSON.stringify(kept))
  assert.equal(tip('PROJ-1_1'), tip('origin/PROJ-1_1'))
  assert.equal(f.git('branch', '--list', 'PROJ-1_2'), '')
  assert.equal(readFileSync(join(f.repo, 'base'), 'utf8'), 'half-written')
})

test('a run that was cut off has moved nothing, and its folder goes the next time', async () => {
  asideStack()
  const before = tips()
  // In a process of its own, which is killed while it's at the second branch.
  const script = join(f.repo, '..', 'cut-off.mjs')
  writeFileSync(
    script,
    `import { restack } from ${JSON.stringify(join(process.cwd(), 'src/restack.ts'))}
import { runGit } from ${JSON.stringify(join(process.cwd(), 'src/stack.ts'))}
let n = 0
await restack(runGit, ${JSON.stringify(f.repo)}, ({ phase }) => phase === 'rebased' && ++n === 1 && process.kill(process.pid, 'SIGKILL'), null, 'PROJ-1')`
  )
  assert.throws(() => execFileSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), script], { stdio: 'ignore' }))
  assert.equal(folders(), 2, 'its folder is left')
  assert.equal(tips(), before)
  const stack = await discoverStack(runGit, f.repo, KEY)
  assert.ok(stack.kind === 'stack' && stack.entries.every((entry) => !entry.worktree), "and isn't taken for a workspace")
  await tidy(runGit, f.repo, async () => false)
  expectUntouched()
  assert.equal((await restack(runGit, f.repo, silent, null, KEY)).kind, 'done')
})

test('a run that is still at it keeps its folder', async () => {
  asideStack()
  let during = 0
  const git: Git = async (cwd, args, env) => {
    const result = await runGit(cwd, args, env)
    if (args.includes('rebase') && !during) {
      await tidy(runGit, f.repo, async () => false)
      during = folders()
    }
    return result
  }
  assert.equal((await restack(git, f.repo, silent, null, KEY)).kind, 'done')
  assert.equal(during, 2)
})

test("Claude Code's folder stays while its terminal is open or something is halfway, and goes after", async () => {
  clashing()
  const before = tips()
  const terminal = { workspaceId: 'ws-1', terminalId: 'term-1' }
  const folder = await inClaudeFolder(runGit, f.repo, KEY, 'refs/heads/PROJ-1_2', async () => terminal)
  const isThere = async () => (await claudeFolder(runGit, f.repo, KEY)) === folder
  await tidy(runGit, f.repo, async ({ terminalId }) => terminalId === 'term-1')
  assert.ok(await isThere(), 'its terminal is open')

  await runGit(folder, ['rebase', 'PROJ-1_1', 'PROJ-1_2'])
  await tidy(runGit, f.repo, async () => false)
  assert.ok(await isThere(), 'halfway through a rebase')
  await giveUp(runGit, f.repo, KEY)
  assert.ok(!(await isThere()))
  assert.equal(tips(), before, 'its branch is back as it was')

  await inClaudeFolder(runGit, f.repo, KEY, 'refs/heads/PROJ-1_2', async () => terminal)
  await tidy(runGit, f.repo, async () => false)
  assert.ok(!(await isThere()), 'nothing left to lose')
  assert.ok(!existsSync(join(f.repo, '.claude')))
})

test("what else is in .claude stays", async () => {
  asideStack()
  mkdirSync(join(f.repo, '.claude', 'worktrees', 'mine'), { recursive: true })
  await restack(runGit, f.repo, silent, null, KEY)
  assert.ok(existsSync(join(f.repo, '.claude', 'worktrees', 'mine')))
  assert.ok(!existsSync(join(f.repo, '.claude', 'worktrees', 'stacked-prs')))
})
