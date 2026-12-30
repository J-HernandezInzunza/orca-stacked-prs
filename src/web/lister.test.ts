import { assert, test } from 'orca/testing'
import type { StackStatus, StackSummary } from '../protocol'
import { showcase } from '../testing/showcase'
import { createLister, listTiming, type ListDeps, type Listed, type RememberedList } from './lister'

const machine = showcase('APP-51').requests as unknown as {
  'stacks.list'(): { stacks: StackSummary[] }
  'stacks.status'(input: { key: string }): StackStatus
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5))
const RECENT = 6

/** A lister on the showcase's seven stacks, one of them old, where every answer comes at once unless the test replaces it. */
function start(changes: Partial<ListDeps> = {}) {
  const shown: Listed[] = []
  const calls: string[] = []
  let kept: RememberedList | null = null
  const answers = {
    readList: async () => ({ ...machine['stacks.list'](), unmatched: [], noBase: [], claims: {} }),
    readStatus: async (key: string) => machine['stacks.status']({ key }),
    ...changes
  }
  const lister = createLister({
    recall: () => kept,
    remember: (list) => (kept = list),
    ...answers,
    readList: () => (calls.push('list'), answers.readList()),
    readStatus: (key) => (calls.push(key), answers.readStatus(key)),
    show: (listed) => shown.push(listed)
  })
  return { lister, shown, calls, answers, kept: () => kept }
}

test('git shows first, then PRs four stacks at a time', async () => {
  const waiting: (() => void)[] = []
  const { lister, calls } = start({ readStatus: (key) => new Promise((resolve) => waiting.push(() => resolve(machine['stacks.status']({ key })))) })
  void lister.check()
  await settled()
  assert.equal(lister.now().found?.stacks.length, 7)
  assert.equal(calls.length, 1 + 4)
  waiting.shift()!()
  await settled()
  assert.equal(calls.length, 1 + 5)
})

test('no card changes group by itself: only on coming to the list, or once Refresh has read everything', async () => {
  const { lister } = start()
  const places = () => Object.keys(lister.now().placedBy).length
  await lister.check()
  assert.equal(places(), 0)
  lister.arrive()
  assert.equal(places(), RECENT)

  const other = start()
  await other.lister.check()
  other.shown.length = 0
  other.lister.refresh()
  await settled()
  assert.deepEqual([...new Set(other.shown.map(({ placedBy }) => Object.keys(placedBy).length))], [0, RECENT])
})

test("going back to the list doesn't read PRs that were just read; Refresh does", async () => {
  const { lister, calls } = start()
  await lister.check()
  calls.length = 0
  await lister.check()
  assert.deepEqual(calls, ['list'])
  lister.refresh()
  await settled()
  assert.equal(calls.length, 1 + 1 + RECENT)
})

test("older stacks' PRs are read once they're opened", async () => {
  const { lister, calls } = start()
  await lister.check()
  assert.ok(!calls.includes('fix-tax'))
  lister.showOlder(true)
  await settled()
  assert.ok(calls.includes('fix-tax'))
})

test('PRs that fail leave the last ones, say why, and are tried again', async () => {
  const { lister, answers } = start()
  const { readStatus } = answers
  await lister.check()
  answers.readStatus = async () => { throw new Error('no network') }
  const usual = listTiming.retryMs
  listTiming.retryMs = [10]
  lister.refresh()
  await settled()
  assert.equal(lister.now().unread['APP-51'].message, 'no network')
  assert.equal(lister.now().prs['APP-51'].status.kind, 'ok')
  answers.readStatus = readStatus
  await new Promise((resolve) => setTimeout(resolve, 30))
  listTiming.retryMs = usual
  assert.deepEqual(lister.now().unread, {})
  lister.stop()
})

test("a list that can't be read keeps the last one", async () => {
  const { lister, answers } = start()
  await lister.check()
  answers.readList = async () => { throw new Error('git is gone') }
  await lister.check()
  assert.equal(lister.now().problem, 'git is gone')
  assert.equal(lister.now().found?.stacks.length, 7)
  lister.stop()
})

test('leaving the list drops what was on its way', async () => {
  const { lister, shown } = start()
  void lister.check()
  lister.stop()
  const before = shown.length
  await settled()
  assert.equal(shown.length, before)
  assert.equal(lister.now().since, null)
})

test("a change in git during Refresh doesn't cut it short", async () => {
  const { lister, calls } = start()
  await lister.check()
  calls.length = 0
  lister.refresh()
  void lister.check()
  await settled()
  assert.equal(Object.keys(lister.now().placedBy).length, RECENT)
  assert.equal(calls.filter((call) => call === 'list').length, 2, 'and git is read once more after')
})

test('Refresh takes over from a quiet check, which would skip what was just read', async () => {
  const { lister, calls } = start()
  await lister.check()
  calls.length = 0
  void lister.check()
  lister.refresh()
  lister.refresh()
  await settled()
  assert.equal(calls.filter((call) => call !== 'list').length, RECENT, 'every recent stack once')
  assert.equal(lister.now().since, null)
})
