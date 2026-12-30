import { assert, test } from 'orca/testing'
import type { BranchPlan, WorkspacePlan } from '../closeout'
import type { Closing, Plan } from './closer'
import { closingPageOf, type ClosingItem } from './closing-page'
import { WAITING, type Notice } from './page'

const NOW = Date.parse('2026-01-05T12:00:00Z')
const pr = (id: number, state: string) => ({ id, state, host: 'github' }) as unknown as BranchPlan['pr']
const plan: Plan = {
  kind: 'plan',
  key: 'APP-38',
  workspaces: [{ id: 'w', path: '/work/APP-38', folder: '/work/APP-38', branch: 'APP-38_2', repo: 'dashboard', main: false, dirty: false, action: 'complete' } as WorkspacePlan],
  releases: [{ repo: 'dashboard', branch: 'APP-38_2', path: '/work/APP-38', main: false, action: 'release', to: 'origin/develop' }],
  branches: [
    { repo: 'dashboard', branch: 'APP-38_1', pr: pr(71, 'MERGED'), local: { action: 'delete', tip: '1f3a9c2' }, origin: { action: 'delete', tip: '1f3a9c2' } },
    { repo: 'dashboard', branch: 'APP-38_2', pr: pr(74, 'MERGED'), local: { action: 'keep', reason: 'not-in-pr', commits: 2, tip: '8d07b4e' }, origin: { action: 'gone' } }
  ]
}
const run = { status: 'running', workspaces: {}, releases: {}, copies: {}, folded: [], removed: [], restores: [] } as NonNullable<Closing['run']>
const closing = (changes: Partial<Closing> = {}): Closing => ({ key: 'APP-38', repo: 'dashboard', doing: null, since: null, check: { view: plan, steps: [], cli: true }, problem: null, run: null, optIn: {}, remove: false, result: null, ...changes })
const pageOf = (changes: Partial<Closing> = {}) => closingPageOf(closing(changes), NOW)
const items = (changes: Partial<Closing> = {}) => pageOf(changes).closing!.items as ClosingItem[]
const button = (changes: Partial<Closing> = {}) => (pageOf(changes).buttons as { text: string; blocked: string | null }[])[1]

test('places are kept while it checks, and the status names the step', () => {
  const page = pageOf({ check: null, since: NOW - 2000, doing: 'Read PRs' })
  assert.equal(page.closing?.items, WAITING)
  assert.equal(page.status.text, 'Read PRs…')
  assert.ok(button({ check: null, since: NOW }).blocked)
})

test('the plan reads as headings with a row for each thing it does', () => {
  assert.deepEqual(items().map(({ key }) => key), [
    'heading:workspaces',
    'workspace:w',
    'heading:checkouts',
    'choice:remove',
    'checkout:dashboard:/work/APP-38',
    'heading:branches',
    'branch:dashboard:APP-38_1',
    'branch:dashboard:APP-38_2'
  ])
  assert.equal(button().blocked, null)
})

test("no row comes, goes or gains a note while it runs, so nothing can move", () => {
  const shape = (changes: Partial<Closing>) => items(changes).map((item) => [item.key, 'note' in item ? item.note : null, 'choice' in item ? item.choice?.kind : null])
  const failed = { ...run, status: 'stopped' as const, copies: { 'dashboard:APP-38_1:local': { failed: 'it moved' } } }
  assert.deepEqual(shape({ run }), shape({}))
  assert.deepEqual(shape({ run: failed }), shape({}))
  assert.deepEqual(shape({ run: { ...run, status: 'done' } }), shape({}))
})

test('what restores the branches comes last, one block for each repo', () => {
  const restores = ['git branch APP-38_1 1f3a9c2', 'git push origin 1f3a9c2:refs/heads/APP-38_1'].map((command) => ({ repo: 'dashboard', command }))
  const last = items({ run: { ...run, restores } }).at(-1)
  assert.deepEqual(last, { key: 'restore:dashboard', kind: 'restore', repo: 'dashboard', commands: restores.map(({ command }) => command).join('\n') })
})

test('ticking a declined branch keeps the note that says what it loses', () => {
  const declined = { ...plan, branches: [{ ...plan.branches[0], pr: pr(71, 'DECLINED'), local: { action: 'opt-in', tip: '8d07b4e' } } as BranchPlan] }
  const check = { view: declined, steps: [], cli: true }
  const note = (optIn: Closing['optIn']) => (items({ check, optIn }).at(-1) as Extract<ClosingItem, { kind: 'work' }>).note
  assert.match(note({}) ?? '', /isn't merged anywhere/)
  assert.equal(note({ 'dashboard:APP-38_1': true }), note({}))
})

test('Delete anyway has its place from the start, and works once the run is over', () => {
  const choice = (changes: Partial<Closing>) => (items(changes).at(-1) as Extract<ClosingItem, { kind: 'work' }>).choice
  assert.equal(choice({})?.isBlocked, true)
  assert.equal(choice({ run: { ...run, status: 'done' } })?.isBlocked, false)
  assert.equal(choice({ run: { ...run, status: 'done', copies: { 'dashboard:APP-38_2:local': 'running' } } })?.isBlocked, true)
})

test("without Orca's CLI, only the branches are offered, and it says how to turn it on", () => {
  const keys = items({ check: { view: plan, steps: [], cli: false } }).map(({ key }) => key)
  assert.ok(!keys.includes('workspace:w') && !keys.includes('choice:remove'))
  assert.ok(keys.includes('note:cli'))
})

test('a stack with a PR still open says which, and can be checked again', () => {
  const page = pageOf({ check: { view: { kind: 'not-offered', reason: 'unfinished', branches: ['APP-38_2'] }, steps: [], cli: true } })
  assert.match((page.body as Notice).text, /APP-38_2/)
  assert.equal((page.body as Notice).canRetry, true)
  assert.equal(page.closing, null)
})

test('a stopped run can carry on, and one that kept nothing has no stack to go back to', () => {
  assert.deepEqual([button({ run: { ...run, status: 'stopped' } }).text, button({ run: { ...run, status: 'stopped' } }).blocked], ['Carry on', null])
  const only = { ...plan, branches: [plan.branches[0]] }
  const [back, list] = pageOf({ check: { view: only, steps: [], cli: true }, run: { ...run, status: 'done' } }).buttons as { text: string; blocked: string | null }[]
  assert.ok(back.blocked)
  assert.equal(list.text, 'All stacks')
})
