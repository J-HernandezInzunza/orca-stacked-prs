import { assert, test } from 'orca/testing'
import type { StackStatus, StackSummary } from '../protocol'
import { showcase } from '../testing/showcase'
import { listPageOf, type ListItem } from './list-page'
import { NOTHING_LISTED, type Listed } from './lister'
import { WAITING, type Notice, type Pill, type Slot } from './page'

const NOW = Date.now()
const machine = showcase('APP-51').requests as unknown as {
  'stacks.list'(): { stacks: StackSummary[] }
  'stacks.status'(input: { key: string }): StackStatus
}
const { stacks } = machine['stacks.list']()
const statuses = Object.fromEntries(stacks.map(({ key }) => [key, machine['stacks.status']({ key })]))
const prs = Object.fromEntries(Object.entries(statuses).map(([key, status]) => [key, { status, at: NOW, branches: '' }]))

const listed = (changes: Partial<Listed> = {}): Listed => ({ ...NOTHING_LISTED, found: { stacks, unmatched: [], noBase: [], claims: {} }, foundAt: NOW, prs, placedBy: statuses, ...changes })
const itemsIn = (changes: Partial<Listed> = {}) => listPageOf(listed(changes), NOW).items as ListItem[]
const card = (key: string, changes: Partial<Listed> = {}) => itemsIn(changes).find((item) => item.kind === 'stack' && item.stack === key) as Extract<ListItem, { kind: 'stack' }>
const texts = (pills: Slot<Pill>[]) => pills.map((pill) => (pill === WAITING ? 'waiting' : (pill?.text ?? null)))

test('stacks come in groups, yours that are finished first', () => {
  assert.deepEqual(itemsIn().map(({ key }) => key), [
    'heading:Ready to close out', 'stack:APP-38',
    'heading:In progress', 'stack:APP-42', 'stack:APP-51', 'stack:APP-57',
    'heading:Shared', 'stack:APP-53',
    'heading:Not mine', 'stack:OPS-77',
    'older'
  ])
})

test('a card keeps places for its PRs until they are read', () => {
  assert.deepEqual(texts(card('APP-51', { prs: {}, since: NOW }).pills), ['waiting', 'waiting'])
  assert.deepEqual(texts(card('APP-51').pills), ['3 open', null])
  assert.deepEqual(texts(card('APP-57').pills), ['1 open', '1 no PR'])
})

test('a refresh leaves the PRs on the cards', () => {
  assert.deepEqual(texts(card('APP-51', { since: NOW, waitingFor: ['APP-51'] }).pills), ['3 open', null])
})

test('a stack in several repos has a line for each', () => {
  assert.deepEqual(card('APP-42').repos.map(({ name, detail, pill }) => [name, detail, ...texts([pill])]), [
    ['catalog', '1 branch', '1 open'],
    ['dashboard', '2 branches, 1 not pushed', '1 open']
  ])
})

test('the focused stack is marked, and a finished one is green', () => {
  assert.equal(card('APP-51').isCurrent, true)
  assert.equal(card('APP-38').isReady, true)
  const items = listPageOf(listed(), NOW, { reason: null, current: 'APP-57' }).items as ListItem[]
  assert.deepEqual(items.flatMap((item) => (item.kind === 'stack' && item.isCurrent ? [item.stack] : [])), ['APP-57'], "git's word comes before Orca's")
})

test('older stacks show once they are opened', () => {
  assert.equal(card('fix-tax'), undefined)
  assert.ok(card('fix-tax', { isOlderOpen: true }))
})

test('the status says how far a slow check is, and why PRs are missing', () => {
  const status = (changes: Partial<Listed>) => listPageOf(listed(changes), NOW).status
  assert.equal(status({ since: NOW - 1000, waitingFor: ['APP-51', 'APP-57'] }).text, 'Reading PRs: 2 to go…')
  assert.equal(status({ unread: { 'APP-57': { kind: 'unavailable', message: '', reason: 'signed-out', host: 'Bitbucket' } } }).text, "Bitbucket isn't connected.")
})

test('it says why it stands in for a stack, and when there are none', () => {
  assert.equal(listPageOf(listed(), NOW, { reason: "develop isn't part of a stack", current: null }).subtitle, "develop isn't part of a stack")
  const none = listPageOf(listed({ found: { stacks: [], unmatched: [], noBase: [], claims: {} } }), NOW)
  assert.equal((none.body as Notice).title, 'No stacks')
})
