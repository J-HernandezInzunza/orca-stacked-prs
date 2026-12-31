// Runs the close-out page's own requests through the real worker, on throwaway git repos with real branches and worktrees.
// Only the PRs, Orca's workspace list and its CLI are stand-ins. Afterwards the page's own commands put the branches back.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { makeFakeBitbucket, pr, type RawPr } from '../testing/fake-bitbucket'
import { changeOnOrigin, makeFixture, makeStack, mergeOnOrigin, type Fixture } from '../testing/fixture'
import * as main from '../worker'
import { closingPace, createCloser } from './closer'
import { closingPageOf, type ClosingItem } from './closing-page'

closingPace.leastMs = 0
const KEY = 'PROJ-1'
const saved = { path: process.env.PATH, ssh: process.env.GIT_SSH_COMMAND, fetch: globalThis.fetch }
let f: Fixture
let stop: (() => Promise<unknown>) | null = null
afterEach(async () => {
  await stop?.()
  stop = null
  process.env.PATH = saved.path
  if (saved.ssh === undefined) delete process.env.GIT_SSH_COMMAND
  else process.env.GIT_SSH_COMMAND = saved.ssh
  globalThis.fetch = saved.fetch
  f?.cleanup()
})

/** A stack of three, pushed, with every PR merged. Its branches are still everywhere, and develop is what's checked out. */
function mergedStack(): { origin: string; root: string } {
  f = makeFixture()
  makeStack(f, KEY, 3)
  f.git('checkout', '-q', 'develop')
  for (const n of [1, 2, 3]) mergeOnOrigin(f, `${KEY}_${n}`, 'develop', { deleteSource: false })
  return { origin: f.git('remote', 'get-url', 'origin'), root: dirname(f.repo) }
}

/** Every branch of the stack with its tip, here and on origin. */
const tips = (origin: string) => ({
  local: f.git('for-each-ref', '--format=%(refname:short) %(objectname)', `refs/heads/${KEY}_*`),
  origin: f.git('ls-remote', '--heads', origin, `refs/heads/${KEY}_*`)
})
const branchAt = (path: string) => f.git('-C', path, 'branch', '--show-current')

/** Opens the page on the repo as it is now, with its worker behind it. */
async function openPage(origin: string, { prs, mode }: { prs?: RawPr[]; mode?: 'forget' } = {}) {
  const bin = join(dirname(f.repo), 'bin')
  mkdirSync(bin, { recursive: true })
  const script = (name: string, text: string) => {
    writeFileSync(join(bin, name), text)
    chmodSync(join(bin, name), 0o755)
    return join(bin, name)
  }
  // Fetches and pushes to "bitbucket.org" really run, on the bare repo beside this one.
  process.env.GIT_SSH_COMMAND = script('ssh', `#!/bin/sh\nfor last; do :; done\ncase "$last" in git-upload-pack*) exec git-upload-pack '${origin}';; git-receive-pack*) exec git-receive-pack '${origin}';; esac\nexit 1\n`)
  f.git('remote', 'set-url', 'origin', 'git@bitbucket.org:team/back.git')
  // Orca's CLI removes a workspace as git does: never one with changes.
  script('orca', `#!/bin/sh\n[ -e '${bin}/orca-fails' ] && { echo 'the archive script failed' >&2; exit 1; }\necho "$2 $4" >> '${bin}/orca-calls'\n[ "$2" = rm ] && { git -C '${f.repo}' worktree remove "\${4#path:}" || exit 1; }\necho '{"ok":true}'\n`)
  process.env.PATH = `${bin}:${saved.path}`
  const merged = [1, 2, 3].map((n) => pr(n, `${KEY}_${n}`, n === 1 ? 'develop' : `${KEY}_${n - 1}`, 'MERGED', false, f.git('rev-parse', `refs/remotes/origin/${KEY}_${n}`)))
  globalThis.fetch = makeFakeBitbucket(prs ?? merged).fetch as typeof fetch

  const folders = f.git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9))
  const workspaces = () =>
    folders.filter((path) => existsSync(path)).map((path, i) => ({ id: `ws-${i}`, kind: 'worktree', name: path, path, branch: branchAt(path) || null, hostId: 'local' }))
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own', 'secrets:own'],
    settings: { orcaCli: true },
    secrets: { bitbucket: JSON.stringify({ email: 'jo@example.com', token: 'tok' }) },
    results: {
      'workspace.readContext': { workspaceId: 'ws-0', branch: 'develop', displayName: 'back', terminals: [] },
      'workspace.list': () => ({ workspaces: workspaces(), truncated: false }),
      'project.list': { projects: [{ id: 'p', name: 'back', kind: 'git', hostId: 'local', path: f.repo }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  stop = () => worker.deactivate()
  const closer = createCloser({
    check: (input) => worker.request('closeout.check', input),
    complete: (input) => worker.request('closeout.complete', input),
    release: (input) => worker.request('closeout.release', input),
    remove: (copy) => worker.request('closeout.delete', copy),
    hold: () => async () => {},
    forgetClaim: () => {},
    remember: () => {},
    show: () => {}
  })
  const items = () => closingPageOf(closer.now()!, Date.now()).closing!.items as ClosingItem[]
  const page = {
    closer,
    bin,
    async settle() {
      const isBusy = () => {
        const { since, run } = closer.now()!
        return since !== null || run?.status === 'running' || Object.values(run?.copies ?? {}).includes('running')
      }
      do await new Promise((resolve) => setTimeout(resolve, 10))
      while (isBusy())
    },
    async run() {
      closer.run()
      await page.settle()
    },
    marks: () => Object.fromEntries(items().flatMap((item) => (item.kind === 'work' ? [[item.key.replace(/^(\w+):(.*[:/])?/, '$1 '), item.mark]] : []))),
    /** Runs the commands at the end of the page, in the repo's folder, as someone would paste them. */
    putBack() {
      const commands = items().flatMap((item) => (item.kind === 'restore' ? [item.commands] : [])).join('\n')
      execFileSync('sh', ['-ec', commands], { cwd: f.repo, stdio: 'pipe' })
      return commands.split('\n').filter(Boolean).length
    }
  }
  closer.open({ key: KEY, repo: 'back', mode })
  await page.settle()
  assert.equal(closer.now()!.check?.view.kind, 'plan', JSON.stringify(closer.now()))
  assert.deepEqual(closer.now()!.check!.steps.filter(({ state }) => state !== 'done'), [], 'every repo was really fetched')
  return page
}

test('a merged stack goes from here and origin, and its commands bring every branch back', async () => {
  const { origin } = mergedStack()
  const workspace = f.worktree(`${KEY}_3`)
  f.git('checkout', '-q', `${KEY}_1`)
  const before = tips(origin)
  const page = await openPage(origin)
  assert.deepEqual(tips(origin), before, 'checking changes nothing')

  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.deepEqual(tips(origin), { local: '', origin: '' })
  assert.equal(branchAt(f.repo), 'develop', 'the main folder is on its base branch')
  assert.equal(f.git('-C', workspace, 'rev-parse', 'HEAD'), f.git('rev-parse', 'origin/develop'), 'the workspace is kept, at the latest develop')

  assert.equal(page.putBack(), 6)
  assert.deepEqual(tips(origin), before)
})

test('a delete that fails stops it there, and carrying on finishes it with every command kept', async () => {
  const { origin } = mergedStack()
  const before = tips(origin)
  const page = await openPage(origin)
  // Origin refuses to let one branch go.
  const hook = join(origin, 'hooks', 'update')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh\n[ "$1" = refs/heads/${KEY}_2 ] && { echo 'protected branch' >&2; exit 1; }\nexit 0\n`)
  chmodSync(hook, 0o755)

  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'stopped')
  assert.deepEqual(page.marks(), { [`branch ${KEY}_1`]: 'done', [`branch ${KEY}_2`]: 'failed', [`branch ${KEY}_3`]: 'waiting' })
  assert.match(tips(origin).origin, new RegExp(`${KEY}_2\\n.*${KEY}_3$`), 'nothing after it was touched')
  assert.match(tips(origin).local, new RegExp(`^${KEY}_3 \\w+$`))

  rmSync(hook)
  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.deepEqual(tips(origin), { local: '', origin: '' })
  assert.equal(page.putBack(), 6, 'the ones from before it stopped are there too')
  assert.deepEqual(tips(origin), before)
})

test('a workspace with uncommitted changes keeps its branch and its files, even when removing is ticked', async () => {
  const { origin } = mergedStack()
  const dirty = f.worktree(`${KEY}_3`)
  const clean = f.worktree(`${KEY}_2`)
  writeFileSync(join(dirty, `${KEY}-3`), 'half an idea')
  writeFileSync(join(dirty, 'new-file.txt'), 'another')
  const before = f.git('rev-parse', `${KEY}_3`)
  const page = await openPage(origin)
  page.closer.setRemove(true)

  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.equal(existsSync(clean), false, 'the clean one is removed, as ticked')
  assert.deepEqual([branchAt(dirty), f.git('rev-parse', `${KEY}_3`)], [`${KEY}_3`, before])
  assert.deepEqual([readFileSync(join(dirty, `${KEY}-3`), 'utf8'), readFileSync(join(dirty, 'new-file.txt'), 'utf8')], ['half an idea', 'another'])
})

test('changes made after the check are kept too: it stops instead', async () => {
  const { origin } = mergedStack()
  const workspace = f.worktree(`${KEY}_3`)
  const page = await openPage(origin)
  page.closer.setRemove(true)
  writeFileSync(join(workspace, 'late.txt'), 'typed meanwhile')
  f.git('checkout', '-q', `${KEY}_1`)
  f.commit('late-commit')
  const late = f.git('rev-parse', `${KEY}_1`)
  f.git('checkout', '-q', 'develop')

  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'stopped')
  assert.equal(readFileSync(join(workspace, 'late.txt'), 'utf8'), 'typed meanwhile')

  // Checked again, both are now kept on purpose.
  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.equal(readFileSync(join(workspace, 'late.txt'), 'utf8'), 'typed meanwhile')
  assert.equal(branchAt(workspace), `${KEY}_3`)
  assert.equal(f.git('rev-parse', `${KEY}_1`), late)
})

test('commits that were never pushed keep their branch, and Delete anyway gives a command that brings them back', async () => {
  const { origin } = mergedStack()
  const workspace = f.worktree(`${KEY}_3`)
  writeFileSync(join(workspace, 'never-pushed'), 'the only copy')
  f.git('-C', workspace, 'add', '-A')
  f.git('-C', workspace, 'commit', '-q', '-m', 'never pushed')
  const before = tips(origin)
  const only = f.git('rev-parse', `${KEY}_3`)
  const page = await openPage(origin)
  page.closer.setRemove(true)

  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.equal(existsSync(workspace), false)
  assert.equal(page.marks()[`branch ${KEY}_3`], 'kept')
  assert.equal(tips(origin).local, `${KEY}_3 ${only}`, 'the only branch left')

  page.closer.askAnyway(`back:${KEY}_3`)
  page.closer.choose({ does: 'delete-anyway', branch: `back:${KEY}_3` })
  await page.settle()
  assert.equal(tips(origin).local, '')
  page.putBack()
  assert.deepEqual(tips(origin), before)
  assert.equal(f.git('show', `${KEY}_3:never-pushed`), 'the only copy')
})

test("a teammate's commit on origin after the merge is never deleted", async () => {
  const { origin } = mergedStack()
  const prs = [1, 2, 3].map((n) => pr(n, `${KEY}_${n}`, 'develop', 'MERGED', false, f.git('rev-parse', `refs/remotes/origin/${KEY}_${n}`)))
  changeOnOrigin(f, `${KEY}_2`, () => f.commit('from-a-teammate'))
  const theirs = f.git('rev-parse', `origin/${KEY}_2`)
  const page = await openPage(origin, { prs })
  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.match(tips(origin).origin, new RegExp(`^${theirs}\\trefs/heads/${KEY}_2$`))
})

test('a declined branch stays unless it is ticked, and then comes back with its command', async () => {
  const { origin } = mergedStack()
  const prs = [1, 2, 3].map((n) => pr(n, `${KEY}_${n}`, 'develop', n === 3 ? 'DECLINED' : 'MERGED', false, f.git('rev-parse', `refs/remotes/origin/${KEY}_${n}`)))
  const before = tips(origin)
  const page = await openPage(origin, { prs })
  await page.run()
  assert.match(tips(origin).local, new RegExp(`^${KEY}_3 \\w+$`))
  page.putBack()

  page.closer.leave()
  page.closer.open({ key: KEY, repo: 'back' })
  await page.settle()
  page.closer.tick(`back:${KEY}_3`, true)
  await page.run()
  assert.deepEqual(tips(origin), { local: '', origin: '' })
  page.putBack()
  assert.deepEqual(tips(origin), before)
})

test("a workspace that can't be removed stops it before any branch goes", async () => {
  const { origin } = mergedStack()
  const workspace = f.worktree(`${KEY}_3`)
  const before = tips(origin)
  const page = await openPage(origin)
  page.closer.setRemove(true)
  writeFileSync(join(page.bin, 'orca-fails'), '')
  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'stopped')
  assert.ok(existsSync(workspace))
  assert.deepEqual(tips(origin), before)
})

test("a teammate's stack is forgotten here only, and what origin doesn't have stays", async () => {
  f = makeFixture()
  makeStack(f, KEY, 3)
  f.commit('not-on-origin')
  f.git('checkout', '-q', 'develop')
  const origin = f.git('remote', 'get-url', 'origin')
  const before = tips(origin)
  // Every commit so far is someone else's now. One of yours on develop shows that the address is right.
  f.git('config', 'user.email', 'me@example.com')
  f.git('commit', '-q', '--allow-empty', '--author', 'Me <me@example.com>', '-m', 'mine')
  f.git('push', '-q')
  const page = await openPage(origin, { prs: [], mode: 'forget' })
  await page.run()
  assert.equal(page.closer.now()!.run?.status, 'done')
  assert.equal(tips(origin).origin, before.origin)
  assert.match(tips(origin).local, new RegExp(`^${KEY}_3 \\w+$`), 'its last commit is only here')
  assert.equal(page.putBack(), 2)
  assert.deepEqual(tips(origin), before)
})
