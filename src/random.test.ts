// A few random runs: you, a teammate and the plugin do things to a stack in any order, and nothing may be lost.
// `npm run test:random` plays as many as you like, each from a new seed.
import { assert, test } from 'orca/testing'
import { randomFrom, shrink } from './testing/random'
import { explain, play, readReplay, stepsOf } from './testing/random-steps'

const STEPS = 15

test('nothing is lost in six random runs', async () => {
  const seeds = [1, 2, 3, 4, 5, 6]
  const playOn = async () => {
    for (let seed = seeds.shift(); seed; seed = seeds.shift()) {
      const steps = stepsOf(seed, STEPS)
      const broke = await play(seed, steps)
      if (broke) assert.fail(`Run ${seed}: ${await explain(seed, steps, broke, 20)}`)
    }
  }
  await Promise.all([playOn(), playOn(), playOn()])
})

test('the same seed gives the same run, and what a run is replayed with reads back as its steps', () => {
  const steps = stepsOf(7, STEPS)
  assert.deepEqual(stepsOf(7, STEPS), steps)
  assert.notDeepEqual(stepsOf(8, STEPS), steps)
  assert.deepEqual(readReplay(`7/${steps.map(({ does, seed }) => `${does}:${seed}`).join('/')}`), [7, steps])
})

test('random choices stay in range and reach all of it', () => {
  const random = randomFrom(1)
  const seen = new Set(Array.from({ length: 200 }, () => random.below(5)))
  assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4])
})

test('a run that broke shrinks to the steps it needs', async () => {
  const all = Array.from({ length: 20 }, (_, i) => i)
  const needed = await shrink(all, async (steps) => steps.includes(3) && steps.includes(17), 100)
  assert.deepEqual(needed, [3, 17])
})
