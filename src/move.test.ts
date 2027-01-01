// What a Restack does to the workspaces you have open on the stack, on real git. Nothing of yours may be lost, whatever you do
// meanwhile and wherever it's cut off.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { finishMoves } from './move'
import { keepMerge, restack, takeOrigin, type RestackResult } from './restack'
import { runGit, type Git } from './stack'
import { changeOnOrigin, makeFixture, makeStack, mergeOnOrigin, type Fixture } from './testing/fixture'

let f: Fixture
afterEach(() => f?.cleanup())

const tip = (ref: string) => f.git('rev-parse', ref)
const branches = () => f.git('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')
const sitsOn = (below: string, branch: string) => f.git('merge-base', below, branch) === tip(below)

/** One of your workspaces. */
function workspaceAt(path: string) {
  const git = (...args: string[]) => f.git('-C', path, ...args)
  return {
    path,
    git,
    write: (name: string, text: string) => writeFileSync(join(path, name), text),
    read: (name: string) => readFileSync(join(path, name), 'utf8'),
    has: (name: string) => existsSync(join(path, name)),
    branch: () => git('branch', '--show-current'),
    status: () => git('status', '--porcelain')
  }
}
type Workspace = ReturnType<typeof workspaceAt>

/**
 * PROJ-1's `_1` got a fix, in `fix` and `base`, that the two above it lack. Those are open in a workspace each, `_2` in the main
 * folder. `alsoFix` is what else the fix does.
 */
function openStack(alsoFix = () => {}): { second: Workspace; third: Workspace } {
  f = makeFixture()
  makeStack(f, 'PROJ-1', 3)
  f.git('checkout', '-q', 'PROJ-1_1')
  appendFileSync(join(f.repo, 'base'), ' fixed')
  f.git('add', 'base')
  alsoFix()
  f.commit('fix')
  f.git('checkout', '-q', 'PROJ-1_2')
  return { second: workspaceAt(f.repo), third: workspaceAt(f.worktree('PROJ-1_3')) }
}

/** Git that does `act` once, right after the `nth` command that has `word` in it. */
function gitThen(word: string, act: () => unknown, nth = 1): Git {
  let seen = 0
  return async (...call) => {
    const result = await runGit(...call)
    if (call[1].includes(word) && ++seen === nth) await act()
    return result
  }
}
/** Runs a Restack that ends right after the `nth` command with `word` in it, as if the plugin was killed there. */
async function cutOff(word: string, nth = 1) {
  const cut = gitThen(word, () => Promise.reject(new Error('cut off')), nth)
  await assert.rejects(restack(cut, f.repo), /cut off/)
}
const refusal = (result: RestackResult) => (result.kind === 'refused' ? result.detail : `not refused: ${result.kind}`)

/** Both workspaces are on their branch, with the fix and nothing uncommitted. */
function expectUpToDate({ second, third }: { second: Workspace; third: Workspace }) {
  assert.ok(sitsOn('PROJ-1_1', 'PROJ-1_2') && sitsOn('PROJ-1_2', 'PROJ-1_3'))
  assert.deepEqual([second.branch(), third.branch()], ['PROJ-1_2', 'PROJ-1_3'])
  assert.deepEqual([second.status(), third.status()], ['', ''])
  assert.ok(second.has('fix') && third.has('fix'), 'with the files of the new commit')
}
const notes = () => existsSync(join(f.repo, '.git', 'stacked-prs-moves'))

test('a stack that is open in two workspaces moves, and both get the new files', async () => {
  const open = openStack()
  assert.deepEqual(await restack(runGit, f.repo), { kind: 'done', moved: ['PROJ-1_2', 'PROJ-1_3'] })
  expectUpToDate(open)
  assert.ok(!notes())
})

test('uncommitted work in any workspace on a branch that has to move stops it before it starts', async () => {
  const { second, third } = openStack()
  const before = branches()
  const changes: [string, (w: Workspace) => void, (w: Workspace) => void][] = [
    ['?? new.txt', (w) => w.write('new.txt', 'mine'), (w) => rmSync(join(w.path, 'new.txt'))],
    ['M base', (w) => w.write('base', 'mine'), (w) => w.git('checkout', '-q', 'base')],
    ['M  base', (w) => (w.write('base', 'mine'), w.git('add', 'base')), (w) => w.git('reset', '-q', '--hard')]
  ]
  for (const workspace of [second, third]) {
    for (const [status, make, undo] of changes) {
      make(workspace)
      const result = await restack(runGit, f.repo)
      assert.equal(result.kind === 'refused' && result.reason, 'dirty')
      assert.match(refusal(result), workspace === third ? /stash your changes in .*wt1 first/ : /stash your changes first/)
      assert.equal(workspace.status(), status)
      undo(workspace)
    }
  }
  assert.equal(branches(), before)
})

test('uncommitted work on a branch that stays where it is stops nothing', async () => {
  const { second } = openStack()
  second.git('checkout', '-q', 'PROJ-1_1')
  second.write('base', 'half-written')
  assert.equal((await restack(runGit, f.repo)).kind, 'done')
  assert.equal(second.read('base'), 'half-written')
  assert.equal(second.branch(), 'PROJ-1_1')
})

test('a file you save while it runs comes along when it is not in the way', async () => {
  const { second, third } = openStack()
  const git = gitThen('rebase', () => {
    second.write('notes.txt', 'mine')
    third.write('PROJ-1-1', 'mine too')
    third.git('add', 'PROJ-1-1')
  })
  assert.equal((await restack(git, f.repo)).kind, 'done')
  assert.ok(sitsOn('PROJ-1_1', 'PROJ-1_2') && sitsOn('PROJ-1_2', 'PROJ-1_3'))
  assert.equal(second.status(), '?? notes.txt')
  assert.equal(third.status(), 'M  PROJ-1-1', 'still staged')
  assert.equal(third.read('PROJ-1-1'), 'mine too')
})

test('a file you save while it runs that is in the way stops it, and everything is as it was', async () => {
  for (const [name, status] of [['base', 'M base'], ['fix', '?? fix']]) {
    const { second, third } = openStack()
    const before = branches()
    // In the second workspace, so the first one has its new files by then, and has to go back.
    const result = await restack(gitThen('rebase', () => third.write(name, 'mine')), f.repo)
    assert.equal(result.kind === 'refused' && result.reason, 'changed')
    assert.match(refusal(result), new RegExp(`Your ${name} in .*wt1 would be overwritten`))
    assert.equal(branches(), before)
    assert.deepEqual([second.branch(), third.branch()], ['PROJ-1_2', 'PROJ-1_3'])
    assert.deepEqual([second.status(), third.status()], ['', status])
    assert.equal(third.read(name), 'mine')
    assert.ok(!second.has('fix'))
    assert.ok(!notes())
    f.cleanup()
  }
})

test('a file git ignores, like an .env, is never overwritten', async () => {
  const { third } = openStack()
  writeFileSync(join(f.repo, '.git', 'info', 'exclude'), 'fix\n')
  third.write('fix', 'my secrets')
  const result = await restack(runGit, f.repo)
  assert.equal(result.kind, 'refused')
  assert.equal(third.read('fix'), 'my secrets')
  assert.equal(third.branch(), 'PROJ-1_3')
})

test('a commit you make while it runs stays on its branch, and nothing moves', async () => {
  const { second, third } = openStack()
  const commit = () => third.git('commit', '-q', '--allow-empty', '-m', 'mine')
  const before = branches().split('\n').filter((line) => !line.startsWith('PROJ-1_3'))
  assert.match(refusal(await restack(gitThen('rebase', commit), f.repo)), /PROJ-1_3 changed in .*wt1 meanwhile/)
  assert.equal(third.git('log', '-1', '--format=%s'), 'mine')
  assert.equal(third.branch(), 'PROJ-1_3')
  assert.ok(!second.has('fix'), 'the other one went back')
  assert.deepEqual(branches().split('\n').filter((line) => !line.startsWith('PROJ-1_3')), before)
})

test('a commit that lands on a branch you have not open stays there too', async () => {
  const { second, third } = openStack()
  third.git('checkout', '-q', '--detach')
  const commit = () => f.git('update-ref', 'refs/heads/PROJ-1_3', f.git('commit-tree', '-p', 'PROJ-1_3', '-m', 'mine', 'PROJ-1_3^{tree}'))
  const before = tip('PROJ-1_2')
  assert.match(refusal(await restack(gitThen('switch', commit), f.repo)), /PROJ-1_3 changed meanwhile/)
  assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_3'), 'mine')
  assert.equal(tip('PROJ-1_2'), before, 'all or none')
  assert.deepEqual([second.branch(), second.status()], ['PROJ-1_2', ''])
})

test('a commit you make in the moment a workspace is on no branch ends up on the branch', async () => {
  const open = openStack()
  const commit = () => open.second.git('commit', '-q', '--allow-empty', '-m', 'mine')
  assert.equal((await restack(gitThen('switch', commit), f.repo)).kind, 'done')
  assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_2'), 'mine')
  assert.equal(open.second.branch(), 'PROJ-1_2')
  assert.equal(open.second.status(), '')
})

test('so does one you amend, or make before the other workspace stops it', async () => {
  const { second } = openStack()
  const amend = () => second.git('commit', '-q', '--amend', '-m', 'reworded')
  assert.equal((await restack(gitThen('switch', amend), f.repo)).kind, 'done')
  assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_2'), 'reworded')
  assert.equal(second.branch(), 'PROJ-1_2')
  f.cleanup()

  const again = openStack()
  const before = [tip('PROJ-1_1'), tip('PROJ-1_3')]
  const git = gitThen('switch', () => {
    again.second.git('commit', '-q', '--allow-empty', '-m', 'mine')
    again.third.write('fix', 'in the way')
  })
  assert.match(refusal(await restack(git, f.repo)), /Only PROJ-1_2 moved, with the commit you just made there/)
  assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_2'), 'mine')
  assert.equal(again.second.branch(), 'PROJ-1_2')
  assert.equal(again.second.status(), '')
  assert.ok(sitsOn('PROJ-1_1', 'PROJ-1_2'))
  assert.deepEqual([tip('PROJ-1_1'), tip('PROJ-1_3')], before)
  assert.equal(again.third.branch(), 'PROJ-1_3')
})

test('so does one you make right before the workspace goes back on its branch, or amend there', async () => {
  for (const how of [['--allow-empty'], ['--amend']]) {
    const { second } = openStack()
    let isMade = false
    const git: Git = async (path, args, ...rest) => {
      const goesBack = args[0] === 'symbolic-ref' && args[2] === 'refs/heads/PROJ-1_2'
      if (goesBack && !isMade) second.git('commit', '-q', '-m', 'just in time', ...how)
      isMade ||= goesBack
      return runGit(path, args, ...rest)
    }
    assert.equal((await restack(git, f.repo)).kind, 'done')
    assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_2'), 'just in time')
    assert.deepEqual([second.branch(), second.status()], ['PROJ-1_2', ''])
    f.cleanup()
  }
})

test('a branch you open while it runs is brought along, or stops it when that is too late', async () => {
  const { third } = openStack()
  third.git('checkout', '-q', '--detach')
  let opened = ''
  assert.equal((await restack(gitThen('rebase', () => (opened = f.worktree('PROJ-1_3'))), f.repo)).kind, 'done')
  assert.equal(workspaceAt(opened).status(), '')
  assert.ok(workspaceAt(opened).has('fix'))
  f.cleanup()

  const again = openStack()
  again.third.git('checkout', '-q', '--detach')
  const before = branches()
  assert.match(refusal(await restack(gitThen('switch', () => f.worktree('PROJ-1_3')), f.repo)), /PROJ-1_3 was checked out in .*wt2 meanwhile/)
  assert.equal(branches(), before)
  assert.equal(again.second.branch(), 'PROJ-1_2')
  assert.equal(again.second.status(), '')
})

test('a workspace with a rebase or a merge of yours halfway is left alone', async () => {
  const { third } = openStack()
  const before = branches()
  third.git('merge', '-q', '-s', 'ours', '--no-commit', 'develop', 'PROJ-1_1')
  assert.equal(third.status(), '', 'nothing to see in its status')
  assert.match(refusal(await restack(runGit, f.repo)), /cannot switch branch while merging/)
  third.git('merge', '--abort')

  third.write('fix', 'clash')
  third.git('add', 'fix')
  third.git('commit', '-q', '-m', 'clash')
  const mine = branches()
  assert.throws(() => third.git('rebase', 'PROJ-1_1'))
  const result = await restack(runGit, f.repo)
  assert.equal(result.kind === 'refused' && result.reason, 'rebase-in-progress')
  third.git('rebase', '--abort')
  assert.equal(branches(), mine)
  assert.notEqual(mine, before)
})

test('a rebase you start while it runs stops it', async () => {
  const { third } = openStack()
  f.git('checkout', '-q', '-b', 'other', 'develop')
  writeFileSync(join(f.repo, 'PROJ-1-3'), 'clash')
  f.git('add', 'PROJ-1-3')
  f.git('commit', '-q', '-m', 'clash')
  f.git('checkout', '-q', 'PROJ-1_2')
  const before = branches()
  const git = gitThen('rebase', () => assert.throws(() => third.git('rebase', 'other')))
  assert.match(refusal(await restack(git, f.repo)), /A rebase was started in .*wt1 meanwhile/)
  third.git('rebase', '--abort')
  assert.equal(branches(), before)
  assert.equal(third.branch(), 'PROJ-1_3')
})

test('a workspace whose folder is gone stops it: it could be on a disk that comes back', async () => {
  const { third } = openStack()
  rmSync(third.path, { recursive: true })
  assert.match(refusal(await restack(runGit, f.repo)), /PROJ-1_3 is checked out in .*wt1, which isn't there.*git worktree prune/)
  f.git('worktree', 'prune')
  assert.equal((await restack(runGit, f.repo)).kind, 'done')
})

test("it waits for an editor's git status that has the workspace's index", async () => {
  const open = openStack()
  const lock = join(f.repo, '.git', 'index.lock')
  const git = gitThen('rebase', () => {
    writeFileSync(lock, '')
    setTimeout(() => rmSync(lock), 250)
  })
  assert.equal((await restack(git, f.repo)).kind, 'done')
  expectUpToDate(open)
})

test('the post-checkout hook runs once per workspace, on its branch, and none runs in the folder it rebases in', async () => {
  openStack()
  const log = join(f.repo, '..', 'hooks.log')
  const hooks = join(f.repo, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\necho "$(git branch --show-current) $3" >> "${log}"\nexit 1\n`, { mode: 0o755 })
  f.git('config', 'rebase.updateRefs', 'true')
  assert.equal((await restack(runGit, f.repo)).kind, 'done', 'whatever the hook says')
  assert.equal(readFileSync(log, 'utf8'), 'PROJ-1_2 1\nPROJ-1_3 1\n')
})

// Each of these is the last git command that a killed run got to.
for (const [when, word, nth, isMoved] of [
  ['one workspace has its new files', 'switch', 1, false],
  ['both have', 'switch', 2, false],
  ['the branches have moved', 'update-ref', 1, true],
  ['one workspace is back on its branch', 'symbolic-ref', 5, true]
] as const) {
  test(`killed when ${when}: nothing looks edited, and the next read puts it right`, async () => {
    const open = openStack()
    const before = branches()
    const script = join(f.repo, '..', 'cut-off.mjs')
    writeFileSync(
      script,
      `import { restack } from ${JSON.stringify(join(process.cwd(), 'src/restack.ts'))}
import { runGit } from ${JSON.stringify(join(process.cwd(), 'src/stack.ts'))}
let seen = 0
const git = async (...call) => {
  const result = await runGit(...call)
  if (call[1].includes(${JSON.stringify(word)}) && ++seen === ${nth}) process.kill(process.pid, 'SIGKILL')
  return result
}
await restack(git, ${JSON.stringify(f.repo)})`
    )
    assert.throws(() => execFileSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), script], { stdio: 'ignore' }))
    assert.deepEqual([open.second.status(), open.third.status()], ['', ''])
    assert.ok([open.second, open.third].some((w) => !w.branch()), 'it was in between')
    assert.equal(branches() !== before, isMoved)

    // Saved before the plugin got to it.
    open.second.write('notes.txt', 'mine')
    await finishMoves(runGit, f.repo)
    assert.equal(open.second.read('notes.txt'), 'mine')
    rmSync(join(f.repo, 'notes.txt'))
    assert.ok(!notes())
    assert.deepEqual([open.second.branch(), open.third.branch()], ['PROJ-1_2', 'PROJ-1_3'])
    assert.deepEqual([open.second.status(), open.third.status()], ['', ''])
    assert.equal(branches() !== before, isMoved)
    assert.equal((await restack(runGit, f.repo)).kind, 'done')
    expectUpToDate(open)
  })
}

test('after a run that was cut off, a commit you made since goes on its branch', async () => {
  for (const [word, isMoved] of [['switch', false], ['update-ref', true]] as const) {
    const { second } = openStack()
    const third = tip('PROJ-1_3')
    await cutOff(word)
    second.git('commit', '-q', '--allow-empty', '-m', 'mine')
    await finishMoves(runGit, f.repo)
    assert.equal(second.branch(), 'PROJ-1_2')
    assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_2'), 'mine')
    assert.equal(second.status(), '')
    assert.ok(sitsOn('PROJ-1_1', 'PROJ-1_2'))
    assert.equal(tip('PROJ-1_3') !== third, isMoved)
    f.cleanup()
  }
})

test('after a run that was cut off, a workspace you went on to something else in is yours', async () => {
  const { second } = openStack()
  await cutOff('update-ref')
  const moved = branches()
  second.git('checkout', '-q', '--detach', 'PROJ-1_3')
  await finishMoves(runGit, f.repo)
  assert.equal(second.branch(), '')
  assert.equal(branches(), moved)
  assert.ok(!notes())
  f.cleanup()

  const again = openStack()
  again.second.git('branch', '-q', 'feature', 'develop')
  await cutOff('update-ref')
  const before = branches()
  again.second.git('checkout', '-q', 'feature')
  again.second.write('fix', 'clash')
  again.second.git('add', 'fix')
  again.second.git('commit', '-q', '-m', 'clash')
  assert.throws(() => again.second.git('rebase', 'PROJ-1_1'))
  await finishMoves(runGit, f.repo)
  assert.equal(again.second.branch(), '', 'still in the middle of it')
  again.second.git('rebase', '--abort')
  assert.equal(again.second.branch(), 'feature')
  assert.deepEqual(branches().split('\n').filter((line) => !line.startsWith('feature')), before.split('\n').filter((line) => !line.startsWith('feature')))
})

test('when git only gets to some of the files it stops, and those go back', async () => {
  // A folder it may not write in, or a full disk: git says so, and that it went well.
  const unwritable: Git = async (cwd, args, env, input) => {
    const result = await runGit(cwd, args, env, input)
    if (!args.includes('--detach') || !args.includes('switch')) return result
    rmSync(join(cwd, 'fix'))
    return { ...result, stderr: 'error: unable to create file fix: Permission denied' }
  }
  // It dies halfway when a filter that has to work doesn't.
  const brokenFilter = () => {
    f.git('config', 'filter.broken.clean', 'cat')
    f.git('config', 'filter.broken.smudge', 'false')
    f.git('config', 'filter.broken.required', 'true')
    writeFileSync(join(f.repo, '.gitattributes'), 'zzz filter=broken\n')
    writeFileSync(join(f.repo, 'zzz'), 'zzz')
    f.git('add', '-A')
  }
  for (const [git, alsoFix, why] of [[unwritable, () => {}, /unable to create file fix/], [runGit, brokenFilter, /filter .* failed/]] as const) {
    const { second, third } = openStack(alsoFix)
    const before = branches()
    const result = refusal(await restack(git, f.repo))
    assert.match(result, /^Git couldn't update .*repo: .*\. No branch was moved\.$/)
    assert.match(result, why)
    assert.equal(branches(), before)
    assert.deepEqual([second.branch(), third.branch()], ['PROJ-1_2', 'PROJ-1_3'])
    assert.deepEqual([second.status(), third.status()], ['', ''])
    assert.equal(second.read('base'), 'base')
    assert.ok(!second.has('fix'))
    f.cleanup()
  }
})

test('what you change inside a submodule stays, whatever submodule.recurse says', async () => {
  const { second } = openStack(() => {
    const sub = join(f.repo, '..', 'sub')
    f.git('init', '-q', sub)
    writeFileSync(join(sub, 'file'), 'one')
    f.git('-C', sub, 'add', 'file')
    f.git('-C', sub, 'commit', '-q', '-m', 'one')
    f.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'sub')
  })
  // Your own copy of it, at another commit than the fix has.
  f.git('-c', 'protocol.file.allow=always', 'merge', '-q', '--no-edit', 'PROJ-1_1')
  f.git('-C', join(f.repo, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'two')
  f.git('commit', '-q', '-am', 'sub two')
  f.git('checkout', '-q', 'PROJ-1_1')
  f.git('commit', '-q', '--allow-empty', '-m', 'another')
  f.git('checkout', '-q', 'PROJ-1_2')
  f.git('-C', join(f.repo, 'sub'), 'checkout', '-q', '-f', f.git('rev-parse', 'HEAD:sub'))
  f.git('config', 'submodule.recurse', 'true')
  assert.equal(second.status(), '')
  const result = await restack(gitThen('rebase', () => second.write('sub/file', 'mine')), f.repo)
  assert.equal(result.kind, 'done', refusal(result))
  assert.equal(second.read('sub/file'), 'mine')
})

test('a run that is still at it is not put back by another read', async () => {
  const open = openStack()
  let meanwhile = ''
  const git = gitThen('switch', async () => {
    await finishMoves(runGit, f.repo)
    meanwhile = open.second.branch()
  })
  assert.equal((await restack(git, f.repo)).kind, 'done')
  assert.equal(meanwhile, '')
  expectUpToDate(open)
})

test('when your change keeps a workspace from going back, it says how, and the next read does it once it can', async () => {
  const { second, third } = openStack()
  const git = gitThen('switch', () => {
    second.write('fix', 'mine')
    third.write('fix', 'in the way')
  })
  assert.match(refusal(await restack(git, f.repo)), /Your fix in .*repo keeps it from going back on PROJ-1_2. Stash it, then run git switch PROJ-1_2/)
  assert.equal(second.read('fix'), 'mine')
  await finishMoves(runGit, f.repo)
  assert.equal(second.branch(), '', 'still in the way')
  second.git('stash', '-q')
  await finishMoves(runGit, f.repo)
  assert.equal(second.branch(), 'PROJ-1_2')
  assert.ok(!notes())
  assert.equal(second.git('stash', 'list').split('\n').length, 1)
})

test("taking origin's copy of a branch updates the workspace it's open in, here or elsewhere", async () => {
  const { third } = openStack()
  changeOnOrigin(f, 'PROJ-1_3', () => f.commit('teammate-fix'))
  assert.ok((await takeOrigin(runGit, f.repo, 'PROJ-1_3')).ok)
  assert.ok(third.has('teammate-fix'))
  assert.equal(third.status(), '')
  assert.equal(third.branch(), 'PROJ-1_3')
})

test('keeping a merge never overwrites an ignored file, or deletes a commit you just made', async () => {
  const merged = () => {
    f = makeFixture()
    makeStack(f, 'PROJ-1', 2)
    mergeOnOrigin(f, 'PROJ-1_2', 'PROJ-1_1', { deleteSource: false })
  }
  merged()
  changeOnOrigin(f, 'PROJ-1_1', () => f.commit('env'))
  writeFileSync(join(f.repo, '.git', 'info', 'exclude'), 'env\n')
  writeFileSync(join(f.repo, 'env'), 'my secrets')
  const stopped = await keepMerge(runGit, f.repo, 'PROJ-1_2')
  assert.match(stopped.ok ? '' : stopped.message, /Your env in .*repo would be overwritten/)
  assert.equal(readFileSync(join(f.repo, 'env'), 'utf8'), 'my secrets')
  f.cleanup()

  merged()
  f.git('checkout', '-q', 'PROJ-1_1')
  const commit = () => f.git('update-ref', 'refs/heads/PROJ-1_2', f.git('commit-tree', '-p', 'PROJ-1_2', '-m', 'mine', 'PROJ-1_2^{tree}'))
  const kept = await keepMerge(gitThen('push', commit), f.repo, 'PROJ-1_2')
  assert.match(kept.ok ? '' : kept.message, /new commits since the check, so it was kept/)
  assert.equal(f.git('log', '-1', '--format=%s', 'PROJ-1_2'), 'mine')
})

test('a branch that is open twice, or that git has locked, stops it and says so', async () => {
  const { second } = openStack()
  const before = branches()
  const lock = join(f.repo, '.git', 'refs', 'heads', 'PROJ-1_3.lock')
  writeFileSync(lock, '')
  assert.match(refusal(await restack(runGit, f.repo)), /Git couldn't move the branches: cannot lock ref 'refs\/heads\/PROJ-1_3'/)
  rmSync(lock)
  f.git('worktree', 'add', '-q', '--force', join(f.repo, '..', 'twice'), 'PROJ-1_2')
  assert.match(refusal(await restack(runGit, f.repo)), /PROJ-1_2 is checked out in both .*repo and .*twice/)
  assert.equal(branches(), before)
  assert.equal(second.status(), '')
})
