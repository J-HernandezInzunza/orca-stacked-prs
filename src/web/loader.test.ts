import { assert, test } from 'orca/testing'
import type { PrsView, StackView } from '../protocol'
import { showcase } from '../testing/showcase'
import { createLoader, timing, type Deps, type Loaded, type Remembered } from './loader'

const machine = showcase('APP-51').requests as unknown as {
  'stack.get'(input: { key: string } | null): StackView
  'prs.get'(input: { key: string }): PrsView
}
const stackOf = (key: string) => machine['stack.get']({ key })
const prsOf = (key: string) => machine['prs.get']({ key })

/** An answer that comes when the test says so. */
function later<T>() {
  let settle = { resolve: (_: T) => {}, reject: (_: Error) => {} }
  const promise = new Promise<T>((resolve, reject) => (settle = { resolve, reject }))
  return { promise, ...settle }
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5))

/** A loader on APP-51, where every part answers at once unless the test replaces it. */
function start(changes: Partial<Deps> = {}) {
  const shown: Loaded[] = []
  const calls: string[] = []
  const kept = new Map<string | null, Remembered>()
  const answers: Omit<Deps, 'show'> = {
    readStack: async () => stackOf('APP-51'),
    readPrs: async () => prsOf('APP-51'),
    readMark: async () => 'as it was',
    fetchOrigin: async () => ({ ok: true }),
    recall: (workspace) => kept.get(workspace) ?? null,
    remember: (workspace, what) => void kept.set(workspace, what),
    ...changes
  }
  const loader = createLoader({
    ...answers,
    readStack: (workspace) => (calls.push('git'), answers.readStack(workspace)),
    readPrs: (stack) => (calls.push('prs'), answers.readPrs(stack)),
    readMark: (workspace) => answers.readMark(workspace),
    fetchOrigin: (stack) => (calls.push('origin'), answers.fetchOrigin(stack)),
    show: (loaded) => shown.push(loaded)
  })
  return { loader, shown, calls, kept, answers, now: () => shown.at(-1)! }
}

/** Runs with short waits, so what happens by itself happens during the test. */
async function hurried(body: () => Promise<void>) {
  const usual = { ...timing }
  Object.assign(timing, { retryMs: [10], ciMs: 10 })
  try {
    await body()
  } finally {
    Object.assign(timing, usual)
  }
}

test('git shows first, and the PRs join it when they arrive', async () => {
  const prs = later<PrsView>()
  const { loader, now } = start({ readPrs: () => prs.promise })
  loader.focus('ws')
  await settled()
  assert.equal(now().view?.kind, 'stack')
  assert.equal(now().prs, null)
  assert.ok(now().waitingFor.includes('prs'))
  prs.resolve(prsOf('APP-51'))
  await settled()
  assert.equal(now().prs?.kind, 'ok')
  assert.equal(now().since, null)
  loader.stop()
})

test('a refresh keeps the stack and its PRs on screen until their replacements are in', async () => {
  const { loader, shown, now } = start()
  loader.focus('ws')
  await settled()
  const before = shown.length
  loader.refresh()
  await settled()
  assert.ok(shown.length > before)
  assert.ok(shown.slice(before).every((loaded) => loaded.view && loaded.prs))
  assert.equal(now().since, null)
  loader.stop()
})

test('the first look at a workspace fetches from origin and reads git again; coming back only reads', async () => {
  const { loader, calls } = start()
  loader.focus('a')
  await settled()
  assert.deepEqual(calls.sort(), ['git', 'git', 'origin', 'prs'])
  loader.focus('b')
  await settled()
  calls.length = 0
  loader.focus('a')
  await settled()
  assert.deepEqual(calls, ['git', 'prs'])
  loader.stop()
})

test("a part that fails keeps what it showed, says why, and doesn't hold up the others", async () => {
  const { loader, answers, now } = start()
  loader.focus('ws')
  await settled()
  const readAt = now().prsReadAt
  answers.readPrs = async () => Promise.reject(new Error('no network'))
  loader.refresh()
  await settled()
  assert.equal(now().prs?.kind, 'ok')
  assert.equal(now().prsReadAt, readAt)
  assert.deepEqual(now().problems.prs, { reason: 'failed', message: 'no network' })
  assert.equal(now().problems.git, undefined)
  loader.stop()
})

test('what failed is tried again by itself, and only that', () =>
  hurried(async () => {
    const { loader, answers, calls, now } = start({ readPrs: async () => Promise.reject(new Error('no network')) })
    loader.focus('ws')
    await settled()
    calls.length = 0
    answers.readPrs = async () => ({ ...prsOf('APP-42') })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(calls, ['prs'])
    assert.equal(now().problems.prs, undefined)
    assert.equal(now().prs?.kind, 'ok')
    loader.stop()
  }))

test('a first look that fails altogether recovers with everything', () =>
  hurried(async () => {
    const { loader, answers, calls, now } = start({ readStack: async () => Promise.reject(new Error('git is gone')) })
    loader.focus('ws')
    await settled()
    assert.equal(now().view, null)
    assert.equal(now().problems.git?.message, 'git is gone')
    answers.readStack = async () => stackOf('APP-51')
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(now().problems.git, undefined)
    assert.equal(now().prs?.kind, 'ok')
    assert.ok(calls.includes('origin'))
    loader.stop()
  }))

test("being signed out waits for the person: it isn't tried again", () =>
  hurried(async () => {
    const { loader, calls, now } = start({ readPrs: async () => ({ kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' }) })
    loader.focus('ws')
    await settled()
    assert.equal(now().problems.prs?.reason, 'signed-out')
    calls.length = 0
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(calls, [])
    loader.stop()
  }))

test('PRs are read again while a build runs, without saying so', () =>
  hurried(async () => {
    const { loader, shown, calls } = start()
    loader.focus('ws')
    await settled()
    const before = shown.length
    calls.length = 0
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.ok(calls.length > 0 && calls.every((call) => call === 'prs'))
    assert.ok(shown.slice(before).every((loaded) => loaded.since === null))
    loader.stop()
  }))

test("an answer for a workspace that's no longer focused is dropped", async () => {
  const slow = later<StackView>()
  const { loader, answers, now } = start({ readStack: () => slow.promise })
  loader.focus('a')
  answers.readStack = async () => stackOf('APP-42')
  answers.readPrs = async () => prsOf('APP-42')
  loader.focus('b')
  await settled()
  slow.resolve(stackOf('APP-51'))
  await settled()
  const { view } = now()
  assert.equal(view?.kind === 'stack' && view.key, 'APP-42')
  loader.stop()
})

test('a workspace seen before starts with what it last showed', async () => {
  const { loader, shown, answers, kept } = start()
  loader.focus('ws')
  await settled()
  loader.stop()
  assert.ok(kept.get('ws')?.prs)
  const reopened = start({ ...answers, readStack: () => later<StackView>().promise })
  reopened.loader.focus('ws')
  assert.equal(reopened.shown[0].view?.kind, 'stack')
  assert.equal(reopened.shown[0].prs?.kind, 'ok')
  assert.ok(shown.length)
  reopened.loader.stop()
})

test("another stack in the same workspace doesn't keep the last one's PRs", async () => {
  const { loader, answers, now } = start()
  loader.focus('ws')
  await settled()
  answers.readStack = async () => stackOf('APP-42')
  answers.readPrs = () => later<PrsView>().promise
  loader.focus('ws')
  await settled()
  const { view, prs } = now()
  assert.equal(view?.kind === 'stack' && view.key, 'APP-42')
  assert.equal(prs, null)
  loader.stop()
})

test('nothing is read while an action holds the workspace, and git is read after', async () => {
  const { loader, calls } = start()
  loader.focus('ws')
  await settled()
  calls.length = 0
  const release = loader.hold('ws')
  loader.focus('ws')
  loader.refresh()
  await settled()
  assert.deepEqual(calls, [])
  await release()
  assert.equal(calls[0], 'git')
  loader.stop()
})

test('an answer already on its way when an action starts is dropped', async () => {
  const slow = later<PrsView>()
  const { loader, now } = start({ readPrs: () => slow.promise })
  loader.focus('ws')
  await settled()
  loader.hold('ws')
  slow.resolve(prsOf('APP-51'))
  await settled()
  assert.equal(now().prs, null)
  assert.deepEqual(now().waitingFor, [])
  loader.stop()
})

test('a branch switched in a terminal is found by looking, and its stack takes the place of the last one', async () => {
  const { loader, answers, calls, now } = start()
  loader.focus('ws')
  await settled()
  await loader.look()
  await settled()
  calls.length = 0
  await loader.look()
  assert.deepEqual(calls, [], 'nothing is read while git stays the same')

  const prs = later<PrsView>()
  Object.assign(answers, { readMark: async () => 'switched', readStack: async () => stackOf('APP-38'), readPrs: () => prs.promise })
  await loader.look()
  await settled()
  assert.deepEqual(calls, ['git', 'prs'])
  assert.equal((now().view as { key: string }).key, 'APP-38')
  assert.equal(now().prs, null, "the last stack's PRs aren't this one's")
  prs.resolve(prsOf('APP-38'))
  await settled()

  Object.assign(answers, { readMark: async () => 'back', readStack: async () => stackOf('APP-51'), readPrs: () => new Promise(() => {}) })
  await loader.look()
  await settled()
  assert.ok(now().prs?.byBranch['APP-51_1'], 'back on a stack seen before, its PRs show at once')
  loader.stop()
})

test('a commit is read from git only, and a push reads the PRs too', async () => {
  const { loader, answers, calls } = start()
  loader.focus('ws')
  await settled()
  const read = async (mark: string, needsPush: boolean) => {
    calls.length = 0
    const stack = stackOf('APP-51') as Extract<StackView, { kind: 'stack' }>
    stack.entries.at(-1)!.needsPush = needsPush
    Object.assign(answers, { readMark: async () => mark, readStack: async () => stack })
    await loader.look()
    await settled()
    return [...calls]
  }
  assert.deepEqual(await read('committed', true), ['git'])
  assert.deepEqual(await read('pushed', false), ['git', 'prs'])
  loader.stop()
})

test("it doesn't look while an action or a fetch is moving branches, or halfway through a rebase", async () => {
  const fetch = later<{ ok: true }>()
  let looks = 0
  const { loader, answers, calls } = start({ fetchOrigin: () => fetch.promise, readMark: async () => (looks++, 'moved') })
  loader.focus('ws')
  await settled()
  await loader.look()
  assert.equal(looks, 0)
  fetch.resolve({ ok: true })
  await settled()
  const release = loader.hold('ws')
  await loader.look()
  assert.equal(looks, 0)
  await release()
  await settled()
  calls.length = 0
  answers.readMark = async () => null as never
  await loader.look()
  assert.deepEqual(calls, [])
  loader.stop()
})
