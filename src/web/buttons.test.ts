import { assert, test } from 'orca/testing'
import type { PrsView } from '../protocol'
import type { StackEntry } from '../stack'
import { showcase } from '../testing/showcase'
import { buttonsOf } from './buttons'
import type { Prs, Stack } from './loader'

const machine = showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack; 'prs.get'(input: { key: string }): PrsView }
const prs = machine['prs.get']({ key: 'APP-51' }) as Prs
/** APP-51, lowest branch first, with each branch changed as given. Its top branch is 1 behind. */
const stackWith = (...changes: Partial<StackEntry>[]): Stack => {
  const stack = machine['stack.get'](null)
  return { ...stack, entries: stack.entries.map((entry, i) => ({ ...entry, ...changes[i] })) }
}
const buttons = (stack: Stack, now: Partial<Parameters<typeof buttonsOf>[0]> = {}) => {
  const [update, restack, push] = buttonsOf({ stack, owner: 'mine', prs, running: null, isFetching: false, ...now })
  return { update, restack, push }
}
const onParents = { behind: 0 }

test('a branch behind the one below: Restack is ready, and Push waits for it', () => {
  const { update, restack, push } = buttons(stackWith())
  assert.equal(update.text, 'Update from develop')
  assert.equal(update.blocked, null)
  assert.equal(restack.blocked, null)
  assert.equal(push.blocked, "APP-51_3 isn't on APP-51_2. Restack first.")
  assert.equal(push.canAsk, true)
})

test('off its parent on a base that moved on too: Push names Update, which does both', () => {
  const { update, push } = buttons(stackWith({ behind: 1 }))
  assert.equal(push.blocked, "APP-51_3 isn't on APP-51_2. Update first, which restacks too.")
  assert.deepEqual([update.isNext, push.canAsk], [true, true])
})

test('the lowest branch behind the base is for Update, not Restack', () => {
  const { update, restack, push } = buttons(stackWith({ behind: 2, needsPush: true }, {}, onParents))
  assert.equal(restack.blocked, 'Every branch sits on the one below.')
  assert.equal(push.blocked, 'APP-51_1 is 2 commits behind develop. Update first.')
  assert.deepEqual([update.isNext, push.isNext, push.canAsk], [true, false, true], 'pressing Push still says how to push anyway')
})

test('Push says how many branches it would send', () => {
  assert.equal(buttons(stackWith({}, { needsPush: true }, { ...onParents, needsPush: true })).push.text, 'Push 2 branches')
  assert.equal(buttons(stackWith({}, {}, { ...onParents, needsPush: true })).push.text, 'Push 1 branch')
  const { push } = buttons(stackWith({}, {}, onParents))
  assert.deepEqual([push.blocked, push.canAsk], ['Origin has every branch as it is here.', false])
})

test('Update keeps room for its longest words, whatever it says now', () => {
  const update = (base: string, running: 'update' | null = null) => buttons({ ...stackWith(), defaultBranch: base }, { running }).update
  assert.deepEqual([update('release/2026', 'update').text, update('release/2026', 'update').widest], ['Updating…', 'Update from release/2026'])
  assert.equal(update('main').widest, 'Update from develop', 'a short name moves nothing when it comes in')
})

test('while one runs it says so, and the others say what they wait for', () => {
  const { update, restack } = buttons(stackWith(), { running: 'restack' })
  assert.deepEqual([restack.text, restack.isRunning], ['Restacking…', true])
  assert.equal(update.blocked, 'Restack is running.')
})

test('Update waits for a fetch, and needs somewhere to rebase', () => {
  assert.equal(buttons(stackWith(), { isFetching: true }).update.blocked, 'Fetching from origin…')
  assert.match(buttons({ ...stackWith(), current: null }).update.blocked ?? '', /Check out one of APP-51's branches/)
})

test('a branch merged into its parent holds Push back', () => {
  assert.match(buttons(stackWith({}, { mergedInto: 'APP-51_1' }, onParents)).push.blocked ?? '', /was merged into APP-51_1/)
})
