import { assert, test } from 'orca/testing'
import type { PrsView } from '../protocol'
import type { StackEntry } from '../stack'
import { showcase } from '../testing/showcase'
import type { Prs, Stack } from './loader'
import { nextStepOf } from './next-step'

const machine = showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack; 'prs.get'(input: { key: string }): PrsView }
const prs = machine['prs.get']({ key: 'APP-51' }) as Prs
/** What's next for APP-51 with everything in place and pushed, but for these changes, lowest branch first. */
function next(...changes: Partial<StackEntry>[]) {
  const stack = machine['stack.get'](null)
  const entries = stack.entries.map((entry, i) => ({ ...entry, behind: 0, needsPush: false, originOnly: [], ...changes[i] }))
  return nextStepOf({ stack: { ...stack, entries }, owner: 'mine', prs })
}

test('a restacked stack whose base moved on: Update comes before Push', () => {
  assert.deepEqual(next({ behind: 1 }, {}, { needsPush: true }), { text: 'Update next. APP-51_1 is 1 commit behind develop.', action: 'update' })
})

test('Update restacks too, so it comes first when both are needed', () => {
  assert.deepEqual(next({ behind: 2 }, {}, { behind: 1 }), { text: 'Update next. It also puts APP-51_3 back on APP-51_2.', action: 'update' })
})

test('on the latest base it is Restack, then Push, then nothing', () => {
  assert.deepEqual(next({}, {}, { behind: 1, needsPush: true }), { text: "Restack next. APP-51_3 isn't on APP-51_2.", action: 'restack' })
  assert.deepEqual(next({}, { needsPush: true }, { needsPush: true }), { text: "Push next. 2 branches have changes that origin doesn't.", action: 'push' })
  assert.deepEqual(next(), { text: 'Origin is up to date.', action: null })
})

test('a base that moved on is no hurry while nothing waits to be pushed', () => {
  assert.deepEqual(next({ behind: 3 }), { text: 'Origin is up to date. develop has 3 commits more, for when you want them.', action: null })
})

test('what has to be settled by hand comes before any button', () => {
  assert.equal(next({ behind: 1 }, { mergedInto: 'APP-51_1' }).action, null)
})
