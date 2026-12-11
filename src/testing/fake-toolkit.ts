// A stand-in atlassian-toolkit bin dir. bitbucket.mjs records every call's args; `pr list` prints `prs`,
// `pr edit ... --dest <b> <id>` prints that PR retargeted. `exitCode` makes every call fail; `stdout`
// makes every call print exactly that.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type FakeToolkit = {
  binDir: string
  /** The last call's args. */
  args: () => string[] | null
  /** Every call's args, in order. */
  calls: () => string[][]
  cleanup: () => void
}

export function makeFakeToolkit(prs: unknown[], { exitCode = 0, stdout = null as string | null } = {}): FakeToolkit {
  const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'stacked-prs-toolkit-')))
  const callsFile = join(binDir, 'calls.json')
  writeFileSync(callsFile, '[]')
  writeFileSync(
    join(binDir, 'bitbucket.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const calls = JSON.parse(readFileSync(${JSON.stringify(callsFile)}, 'utf8'))
calls.push(argv)
writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls))
if (${exitCode} !== 0) { process.stderr.write('✗ boom\\n'); process.exit(${exitCode}) }
const stdout = ${JSON.stringify(stdout)}
if (stdout !== null) { process.stdout.write(stdout); process.exit(0) }
const prs = ${JSON.stringify(prs)}
// Same rules as atlassian-toolkit's parseArgs: a word after --flag is that flag's value.
const positional = [], flags = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (!a.startsWith('--')) { positional.push(a); continue }
  const next = argv[i + 1]
  if (next === undefined || next.startsWith('--')) flags[a.slice(2)] = true
  else { flags[a.slice(2)] = next; i++ }
}
if (positional[1] === 'edit') {
  if (!positional[2]) { process.stderr.write('✗ pr edit: <id> required\\n'); process.exit(1) }
  const pr = prs.find((p) => p.id === Number(positional[2]))
  if (!pr) { process.stderr.write('✗ no such PR\\n'); process.exit(2) }
  process.stdout.write(JSON.stringify({ ...pr, destinationBranch: flags.dest }) + '\\n')
} else if (typeof flags.dest === 'string') {
  const state = typeof flags.state === 'string' ? flags.state : 'OPEN'
  process.stdout.write(JSON.stringify(prs.filter((p) => p.destinationBranch === flags.dest && p.state === state)) + '\\n')
} else {
  // Like the toolkit, a PR carries ci only when --ci asks for it.
  const listed = flags.ci ? prs : prs.map(({ ci, ...rest }) => rest)
  process.stdout.write(JSON.stringify(listed) + '\\n')
}
`
  )
  const calls = (): string[][] => {
    try {
      return JSON.parse(readFileSync(callsFile, 'utf8'))
    } catch {
      return []
    }
  }
  return {
    binDir,
    args: () => calls().at(-1) ?? null,
    calls,
    cleanup: () => rmSync(binDir, { recursive: true, force: true })
  }
}

/** A PR as `bitbucket.mjs pr list --json` prints it (normalizePr). */
export const pr = (
  id: number,
  sourceBranch: string,
  destinationBranch: string,
  state = 'OPEN',
  draft = false,
  sourceCommit: string | null = null
) => ({
  id,
  url: `https://bitbucket.org/ws/repo/pull-requests/${id}`,
  title: `PR ${id}`,
  state,
  draft,
  sourceBranch,
  destinationBranch,
  sourceCommit
})
