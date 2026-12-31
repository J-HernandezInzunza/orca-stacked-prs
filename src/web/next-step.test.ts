import { assert, test } from 'orca/testing'
import type { PrsView } from '../protocol'
import type { StackEntry } from '../stack'
import { showcase } from '../testing/showcase'
import type { Prs, Stack } from './loader'
import { nextStepOf } from './next-step'

const machine = showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack; 'prs.get'(input: { key: string }): PrsView }
const prs = machine['prs.get']({ key: 'APP-51' }) as Prs
/** The button that comes next for APP-51 with everything in place and pushed, but for these changes, lowest branch first. */
function next(...changes: Partial<StackEntry>[]) {
  const stack = machine['stack.get'](null)
  const entries = stack.entries.map((entry, i) => ({ ...entry, behind: 0, needsPush: false, originOnly: [], ...changes[i] }))
  return nextStepOf({ stack: { ...stack, entries }, owner: 'mine', prs })
}

test('a restacked stack whose base moved on: Update comes before Push', () => {
  assert.equal(next({ behind: 1 }, {}, { needsPush: true }), 'update')
})

test('Update restacks too, so it comes first when both are needed', () => {
  assert.equal(next({ behind: 2 }, {}, { behind: 1 }), 'update')
})

test('on the latest base it is Restack, then Push, then nothing', () => {
  assert.equal(next({}, {}, { behind: 1, needsPush: true }), 'restack')
  assert.equal(next({}, { needsPush: true }, { needsPush: true }), 'push')
  assert.equal(next(), null)
})

test('a base that moved on is no hurry while nothing waits to be pushed', () => {
  assert.equal(next({ behind: 3 }), null)
})

test('what has to be settled by hand comes before any button', () => {
  assert.equal(next({ behind: 1 }, { mergedInto: 'APP-51_1' }), null)
})
