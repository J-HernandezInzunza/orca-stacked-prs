// Plays many random runs on throwaway stacks: `npm run test:random`. See src/testing/random-steps.ts for what happens in one.
import { registerHooks } from 'node:module'
import { availableParallelism } from 'node:os'
import { parseArgs } from 'node:util'

// Node runs the plugin's TypeScript as it is, but wants the file's ending.
registerHooks({ resolve: (name, context, next) => next(/^\.\.?\//.test(name) && !/\.\w+$/.test(name) ? `${name}.ts` : name, context) })
const { explain, play, readReplay, stepsOf } = await import('../src/testing/random-steps.ts')

const { values } = parseArgs({
  options: { runs: { type: 'string', default: '100' }, steps: { type: 'string', default: '25' }, seed: { type: 'string' }, replay: { type: 'string' } }
})

if (values.replay) {
  const [seed, steps] = readReplay(values.replay)
  const broke = await play(seed, steps)
  console.log(broke ? `${broke.rule}\n${broke.log.map((line) => `  ${line}`).join('\n')}` : 'Nothing breaks.')
  process.exit(broke ? 1 : 0)
}

const first = Number(values.seed ?? Math.floor(Math.random() * 1e6))
const runs = Number(values.runs)
let next = first
let broken = 0
async function playOn() {
  while (next < first + runs) {
    const seed = next++
    const steps = stepsOf(seed, Number(values.steps))
    const broke = await play(seed, steps)
    if (!broke) {
      process.stdout.write('.')
      continue
    }
    broken++
    console.log(`\nRun ${seed}: ${await explain(seed, steps, broke, 60)}`)
  }
}
console.log(`${runs} runs of ${values.steps} steps, from seed ${first}. A dot is one that kept every rule.`)
await Promise.all(Array.from({ length: availableParallelism() }, playOn))
console.log(broken ? `\n\n${broken} of ${runs} broke a rule.` : `\n\nAll ${runs} kept every rule.`)
process.exit(broken ? 1 : 0)
