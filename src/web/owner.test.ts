import { assert, test } from 'orca/testing'
import type { StackAuthors } from '../protocol'
import type { Claims } from '../stack-list'
import { showcase } from '../testing/showcase'
import { buttonsOf } from './buttons'
import type { Prs, Stack } from './loader'
import { ownerOf } from './owner'

const machine = showcase('APP-38').requests as unknown as { 'stack.get'(input: null): Stack; 'prs.get'(input: { key: string }): Prs }
const DANA = { name: 'Dana Reyes', commits: 2 }
const stackBy = (mine: number, ...others: StackAuthors['others']): Stack => ({ ...machine['stack.get'](null), authors: { mine, others } })
const choices = (stack: Stack, claims: Claims = {}) => ownerOf(stack, claims)?.choices.map(({ does }) => does) ?? null

test('a stack that is all yours says nothing', () => {
  assert.equal(ownerOf(stackBy(4), {}), null)
  assert.equal(ownerOf({ ...stackBy(4), authors: null }, {}), null)
})

test('a shared stack asks, and what was said can be taken back', () => {
  const shared = stackBy(4, DANA)
  assert.match(ownerOf(shared, {})!.text, /You wrote 4 of 6 commits; Dana Reyes 2\./)
  assert.deepEqual(choices(shared), ['mine', 'not-mine'])
  assert.deepEqual(choices(shared, { 'APP-38': 'mine' }), ['undo'])
  assert.deepEqual(choices(shared, { 'APP-38': 'not-mine' }), ['undo', 'forget'])
})

test("a stack with none of your commits can only be forgotten, whatever was said", () => {
  assert.deepEqual(choices(stackBy(0, DANA)), ['forget'])
  assert.deepEqual(choices(stackBy(0, DANA), { 'APP-38': 'mine' }), ['forget'])
})

test('only its owner closes a stack out', () => {
  const blocked = (owner: 'mine' | 'shared' | 'not-mine') => {
    const [first] = buttonsOf({ stack: stackBy(4), owner, prs: machine['prs.get']({ key: 'APP-38' }), running: null, isFetching: false })
    assert.equal(first.action, 'close-out')
    return first.blocked
  }
  assert.equal(blocked('mine'), null)
  assert.match(blocked('shared')!, /whose/)
  assert.match(blocked('not-mine')!, /owner/)
})
