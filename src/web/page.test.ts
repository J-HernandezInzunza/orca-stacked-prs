import { assert, test } from 'orca/testing'
import type { PrsView } from '../protocol'
import type { StackEntry } from '../stack'
import { showcase } from '../testing/showcase'
import { NOTHING, type Loaded, type Prs, type Stack } from './loader'
import { ago, pageOf, WAITING, type Notice, type Row } from './page'

const NOW = Date.parse('2026-01-05T12:00:00Z')
const machine = showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack; 'prs.get'(input: { key: string }): PrsView }
const stack = { ...machine['stack.get'](null), fetchedAt: NOW }
const prs = machine['prs.get']({ key: 'APP-51' }) as Prs

/** APP-51 with everything read a minute ago. */
const loaded = (changes: Partial<Loaded> = {}): Loaded => ({
  ...NOTHING,
  workspace: 'ws',
  view: stack,
  viewReadAt: NOW - 60_000,
  prs,
  prsReadAt: NOW - 60_000,
  ...changes
})
const rows = (changes: Partial<Loaded> = {}) => pageOf(loaded(changes), NOW).body as Row[]
const text = (slot: Row['state']) => (slot === WAITING ? 'waiting' : (slot?.text ?? null))

test('nothing read yet: every place is kept', () => {
  const page = pageOf(NOTHING, NOW)
  assert.equal(page.title, WAITING)
  assert.equal(page.body, WAITING)
  assert.equal(page.status.text, '')
})

test('a branch keeps places for its state, PR and CI until the PRs are read', () => {
  const [top, middle] = rows({ prs: null })
  assert.equal(text(top.pr), 'waiting')
  assert.equal(text(top.ci), 'waiting')
  assert.equal(text(top.state), 'behind _2', 'what git found shows at once')
  assert.equal(text(middle.state), 'waiting', '"in sync" waits for the PRs')
})

test('the rows are the same ones, in the same order, before and after the PRs', () => {
  const keys = (list: Row[]) => list.map((row) => row.key)
  assert.deepEqual(keys(rows({ prs: null })), keys(rows()))
})

test('a branch says its worst state, and its number is kept apart from its name', () => {
  const [top] = rows()
  assert.deepEqual([top.name, top.number], ['APP-51', '_3'])
  assert.equal(text(top.state), 'behind _2')
  assert.match(text(top.more[0].text as never) ?? String(top.more[0].text), /1 behind APP-51_2/)
  assert.equal(text(top.pr), '#303 draft')
  assert.equal(text(top.ci), 'CI failed')
  assert.equal(top.title, 'APP-51_3')
})

test('an opened branch says which commit it sits on, and its own last one', () => {
  const commits = { commit: '5be1d07 Drop the old tables', sitsOn: '3f2a1c9' }
  const linesWith = (changes: Partial<Stack['entries'][number]>) => {
    const entries = stack.entries.map((entry) => ({ ...entry, ...changes }))
    return Object.fromEntries(rows({ view: { ...stack, entries } })[0].more.map(({ term, text }) => [term, text]))
  }
  const { 'Sits on': place, 'Last commit': last } = linesWith({ ...commits, behind: 0 })
  assert.deepEqual([place, last], ['APP-51_2 at 3f2a1c9', '5be1d07 Drop the old tables'])
  assert.equal(linesWith({ ...commits, behind: 1 })['Sits on'], 'APP-51_2 at 3f2a1c9, not its latest')
  const kept = linesWith({ behind: 1 })
  assert.deepEqual([kept['Sits on'], 'Last commit' in kept], ['APP-51_2', false], 'a stack kept from before has none')
})

test("PRs that can't be read free their places, and the status says why", () => {
  const failed = { prs: null, problems: { prs: { reason: 'failed' as const, host: 'GitHub' as const, message: 'no network' } } }
  assert.equal(text(rows(failed)[0].pr), 'PR not read')
  assert.deepEqual(pageOf(loaded(failed), NOW).status, { tone: 'warning', text: "Couldn't read PRs from GitHub.", reason: 'no network' })
})

test('while branches move, only their state changes', () => {
  const step = (phase: 'rebased' | 'pushed' | 'resolving') => {
    const activity = { key: 'APP-51', running: 'restack' as const, result: null, progress: { 'APP-51_3': { branch: 'APP-51_3', phase, from: 'cd24e98', to: '19d4fa2' } } }
    return (pageOf(loaded(), NOW, activity).body as Row[])[0]
  }
  const [before] = rows()
  assert.deepEqual([step('rebased'), step('pushed'), step('resolving')].map((row) => [text(row.state), row.detail]), [['rebased', before.detail], ['pushed', before.detail], ['resolving…', before.detail]])
})

test('a branch says what it is behind: the base by name if there is room, or a branch by its number', () => {
  const state = (base: string) => {
    const entries = stack.entries.map((entry, i) => ({ ...entry, behind: i ? 0 : 1, parent: i ? entry.parent : base }))
    return text(rows({ view: { ...stack, defaultBranch: base, entries } }).at(-2)!.state)
  }
  assert.deepEqual([state('develop'), state('release/2026')], ['behind develop', 'behind base'])
})

test('old PRs that stay after a failure say how old they are', () => {
  const { status, body } = pageOf(loaded({ prsReadAt: NOW - 180_000, problems: { prs: { reason: 'failed' } } }), NOW)
  assert.equal(status.text, "Couldn't read PRs. Last read 3m ago.")
  assert.equal(text((body as Row[])[0].pr), '#303 draft')
})

test("a check says so only once it's noticed, then what it's still waiting for", () => {
  const status = (since: number) => pageOf(loaded({ since: NOW - since, waitingFor: ['prs'] }), NOW).status.text
  assert.equal(status(100), 'Checked 1m ago')
  assert.equal(status(1_000), 'Checking…')
  assert.equal(status(9_000), 'Still waiting for GitHub…')
})

test('a stack that never came can be tried again', () => {
  const page = pageOf({ ...NOTHING, workspace: 'ws', problems: { git: { reason: 'failed', message: 'git is gone' } } }, NOW)
  assert.deepEqual(page.body, { title: "Couldn't read the stack", text: 'git is gone', canRetry: true })
})

test('a workspace without a stack says why', () => {
  const page = pageOf(loaded({ view: { kind: 'standalone', branch: 'develop' }, prs: null }), NOW)
  assert.equal((page.body as Notice).title, "develop isn't part of a stack")
})

test('a stack opened from the list is named before it is read', () => {
  const page = pageOf({ ...NOTHING, workspace: 'stack:APP-42' }, NOW)
  assert.equal(page.title, 'APP-42')
  assert.equal(page.body, WAITING)
})

test('ages are short', () => {
  assert.deepEqual([0, 59, 60 * 3, 60 * 60 * 5, 60 * 60 * 50].map((seconds) => ago(NOW - seconds * 1000, NOW)), ['just now', 'just now', '3m ago', '5h ago', '2d ago'])
})

/** Each branch's place, top first: `off` when it stands aside, and its link to the one below. */
function places(...changes: Partial<StackEntry>[]) {
  const entries = stack.entries.map((entry, i) => ({ ...entry, behind: 0, ...changes[i] }))
  return rows({ view: { ...stack, entries } }).slice(0, -1).map((row) => `${row.isOff ? 'off ' : ''}${row.link}`)
}

test('every branch on the one below: all joined', () => {
  assert.deepEqual(places(), ['joined', 'joined', 'joined'])
})

test('a branch behind the one below stands aside, with its link gone', () => {
  assert.deepEqual(places({}, {}, { behind: 1 }), ['off broken', 'joined', 'joined'])
})

test('what sits on it goes along, still joined to it', () => {
  assert.deepEqual(places({}, { behind: 1 }), ['off joined', 'off broken', 'joined'])
})

test('a branch whose parent is gone stands aside', () => {
  const lost = places({}, {}, { parent: null, parentReason: 'missing' })
  assert.deepEqual(lost.filter((place) => place.startsWith('off')), ['off broken'])
})

test('the base moving on breaks the lowest link, and nothing stands aside', () => {
  assert.deepEqual(places({ behind: 4 }), ['joined', 'joined', 'broken'])
})

test('two branches on the same one: the upper says what it sits on', () => {
  const [top] = rows({ view: { ...stack, entries: stack.entries.map((entry, i) => (i === 2 ? { ...entry, behind: 0, parent: 'APP-51_1' } : entry)) } })
  assert.deepEqual([top.key, top.link, top.isOff], ['APP-51_3', 'apart', false])
  assert.match(top.detail, /^on APP-51_1/)
})

test("what an action left to say shows on its own stack only", () => {
  const result = { tone: 'success' as const, title: 'Restacked', lines: [], choices: [] }
  const activity = (key: string) => ({ key, running: null, progress: {}, result })
  assert.equal(pageOf(loaded(), NOW, activity('APP-51')).result, result)
  assert.equal(pageOf(loaded(), NOW, activity('APP-42')).result, null)
})
