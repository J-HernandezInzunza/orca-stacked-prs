import { assert, test } from 'orca/testing'
import type { PrsView } from '../protocol'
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
  assert.equal(text(top.state), '1 behind', 'what git found shows at once')
  assert.equal(text(middle.state), 'waiting', '"in sync" waits for the PRs')
})

test('the rows are the same ones, in the same order, before and after the PRs', () => {
  const keys = (list: Row[]) => list.map((row) => row.key)
  assert.deepEqual(keys(rows({ prs: null })), keys(rows()))
})

test('a branch says its worst state, and its number is kept apart from its name', () => {
  const [top] = rows()
  assert.deepEqual([top.name, top.number], ['APP-51', '_3'])
  assert.equal(text(top.state), '1 behind')
  assert.equal(text(top.pr), 'PR #303 draft')
  assert.equal(text(top.ci), 'CI failed')
  assert.equal(top.tone, 'danger')
})

test("PRs that can't be read free their places, and the status says why", () => {
  const failed = { prs: null, problems: { prs: { reason: 'failed' as const, host: 'GitHub' as const, message: 'no network' } } }
  assert.equal(text(rows(failed)[0].pr), 'PR not read')
  assert.deepEqual(pageOf(loaded(failed), NOW).status, { tone: 'warning', text: "Couldn't read PRs from GitHub.", reason: 'no network' })
})

test('old PRs that stay after a failure say how old they are', () => {
  const { status, body } = pageOf(loaded({ prsReadAt: NOW - 180_000, problems: { prs: { reason: 'failed' } } }), NOW)
  assert.equal(status.text, "Couldn't read PRs. These are from 3m ago.")
  assert.equal(text((body as Row[])[0].pr), 'PR #303 draft')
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
  assert.equal((page.body as Notice).title, 'No stack here')
})

test('ages are short', () => {
  assert.deepEqual([0, 59, 60 * 3, 60 * 60 * 5, 60 * 60 * 50].map((seconds) => ago(NOW - seconds * 1000, NOW)), ['just now', 'just now', '3m ago', '5h ago', '2d ago'])
})
