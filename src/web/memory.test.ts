import { assert, test } from 'orca/testing'
import type { Stack } from './loader'
import { createMemory } from './memory'

function storage() {
  const items = new Map<string, string>()
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) }
}
const shown = { view: { kind: 'standalone' as const, branch: 'develop' }, viewReadAt: 1, prs: null, prsReadAt: null }

test('the last base outlives a look at a branch without a stack', () => {
  const memory = createMemory(storage())
  assert.equal(memory.recallBase(), null)
  const stack = { kind: 'stack', defaultBranch: 'release/2026' } as unknown as Stack
  memory.remember('a', { ...shown, view: stack })
  memory.remember('b', shown)
  assert.equal(memory.recallBase(), 'release/2026')
})

test('each workspace gets back what it showed, and where it was left', () => {
  const memory = createMemory(storage())
  memory.remember('a', shown)
  memory.rememberPlace('a', { open: ['APP-1_1'] })
  memory.rememberPlace('a', { scroll: 40 })
  assert.deepEqual(memory.recall('a'), shown)
  assert.deepEqual(memory.recallPlace('a'), { open: ['APP-1_1'], scroll: 40 })
  assert.equal(memory.recall('b'), null)
  assert.deepEqual(memory.recallPlace('b'), { open: [], scroll: 0 })
})

test('it knows where the panel was, in the workspace it was in', () => {
  const memory = createMemory(storage())
  assert.equal(memory.recallAt(), null)
  memory.rememberAt('a', 'list')
  assert.deepEqual(memory.recallAt(), { workspace: 'a', at: 'list' })
})

test('it keeps the last 20 workspaces', () => {
  const memory = createMemory(storage())
  for (let i = 0; i < 25; i++) memory.remember(String(i), shown)
  assert.equal(memory.recall('4'), null)
  assert.deepEqual(memory.recall('5'), shown)
})

test('storage that is missing, full or unreadable is the same as none', () => {
  const full = { getItem: () => 'not json', setItem: () => { throw new Error('full') } }
  for (const memory of [createMemory(null), createMemory(full)]) {
    memory.remember('a', shown)
    assert.equal(memory.recall('a'), null)
  }
})
