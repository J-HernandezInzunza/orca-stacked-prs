import { assert, test } from 'orca/testing'
import type { PrInfo } from '../pr-host'
import type { StackEntry } from '../stack'
import { showcase } from '../testing/showcase'
import type { Prs, Stack } from './loader'
import { repairsOf } from './repairs'

const machine = showcase('APP-51').requests as unknown as { 'stack.get'(input: null): Stack; 'prs.get'(input: { key: string }): Prs }
/** APP-51's middle branch and its PR, changed as given. */
function stackWith(entry: Partial<StackEntry>, pr: Partial<PrInfo> = {}) {
  const stack = machine['stack.get'](null)
  const prs = machine['prs.get']({ key: 'APP-51' })
  stack.entries = stack.entries.map((each) => (each.branch === 'APP-51_2' ? { ...each, ...entry } : each))
  const byBranch = { ...prs.byBranch, 'APP-51_2': { ...prs.byBranch['APP-51_2'], ...pr } }
  return { stack, prs: { ...prs, byBranch } as Prs }
}
const labels = ({ stack, prs }: ReturnType<typeof stackWith>) => repairsOf(stack, prs).map(({ choices }) => choices.map(({ label }) => label))

test('a stack that is fine, or whose PRs are not read yet, has nothing to put right', () => {
  const { stack, prs } = stackWith({})
  assert.deepEqual(repairsOf(stack, prs), [])
  assert.deepEqual(repairsOf(stack, null), [])
})

test('a PR aimed at another branch than its parent can be pointed at it', () => {
  const [repair] = repairsOf(...(Object.values(stackWith({}, { destination: 'develop' })) as [Stack, Prs]))
  assert.equal(repair.text, 'PR #302 targets develop, and APP-51_2 sits on APP-51_1.')
  assert.deepEqual(repair.choices[0].step, { does: 'retarget', branch: 'APP-51_2' })
})

test('a branch merged into its parent is kept there or taken out again', () => {
  assert.deepEqual(labels(stackWith({ mergedInto: 'APP-51_1' }, { state: 'MERGED' })), [['Keep in APP-51_1', 'Undo the merge']])
})

test('a merge that was pushed over can be folded back in', () => {
  assert.deepEqual(labels(stackWith({}, { state: 'MERGED', destination: 'APP-51_1' })), [['Fold into APP-51_1']])
})

test('while one runs, the others wait', () => {
  const { stack, prs } = stackWith({ mergedInto: 'APP-51_1' })
  const [{ choices }] = repairsOf(stack, prs, { running: 'repair', repair: { does: 'keep-merge', branch: 'APP-51_2' } })
  assert.deepEqual(choices.map(({ isRunning, isBlocked }) => [isRunning, isBlocked]), [[true, true], [false, true]])
})
