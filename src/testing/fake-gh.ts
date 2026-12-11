// A stand-in `gh` in its own bin dir. Every call's args are recorded. `pr list` prints `prs`, filtered
// like gh: `--search head:<prefix>`, `--base <b>` and `--state`; `pr edit <n> --base <b>` prints the
// PR's URL. `exitCode` makes every call fail (4 is gh's "not logged in"); `stdout` makes every call
// print exactly that. The script runs with this Node, so it needs nothing on PATH.
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type FakeGh = {
  binDir: string
  /** The `gh` executable. */
  bin: string
  /** The last call's args. */
  args: () => string[] | null
  calls: () => string[][]
  cleanup: () => void
}

export function makeFakeGh(prs: unknown[], { exitCode = 0, stdout = null as string | null } = {}): FakeGh {
  const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'stacked-prs-gh-')))
  const callsFile = join(binDir, 'calls.json')
  writeFileSync(callsFile, '[]')
  const bin = join(binDir, 'gh')
  writeFileSync(
    bin,
    `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const argv = process.argv.slice(2)
const calls = JSON.parse(readFileSync(${JSON.stringify(callsFile)}, 'utf8'))
calls.push(argv)
writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls))
if (${exitCode} === 4) { process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n'); process.exit(4) }
if (${exitCode} !== 0) { process.stderr.write('boom\\n'); process.exit(${exitCode}) }
const stdout = ${JSON.stringify(stdout)}
if (stdout !== null) { process.stdout.write(stdout); process.exit(0) }
const prs = ${JSON.stringify(prs)}
const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1] }
if (argv[1] === 'edit') {
  const pr = prs.find((p) => p.number === Number(argv[2]))
  if (!pr) { process.stderr.write('GraphQL: Could not resolve to a PullRequest\\n'); process.exit(1) }
  process.stdout.write(pr.url + '\\n')
} else {
  const state = flag('--state') ?? 'open'
  const head = (flag('--search') ?? '').replace(/^head:/, '')
  const base = flag('--base')
  const listed = prs.filter(
    (p) => (state === 'all' || p.state === state.toUpperCase()) && p.headRefName.startsWith(head) && (base === undefined || p.baseRefName === base)
  )
  process.stdout.write(JSON.stringify(listed) + '\\n')
}
`
  )
  chmodSync(bin, 0o755)
  const calls = (): string[][] => {
    try {
      return JSON.parse(readFileSync(callsFile, 'utf8'))
    } catch {
      return []
    }
  }
  return {
    binDir,
    bin,
    args: () => calls().at(-1) ?? null,
    calls,
    cleanup: () => rmSync(binDir, { recursive: true, force: true })
  }
}

/** A PR as `gh pr list --json …` prints it. `updatedAt` orders them; gh's own order isn't relied on. */
export const ghPr = (
  number: number,
  headRefName: string,
  baseRefName: string,
  state: 'OPEN' | 'MERGED' | 'CLOSED' = 'OPEN',
  overrides: Record<string, unknown> = {}
) => ({
  number,
  url: `https://github.com/me/repo/pull/${number}`,
  title: `PR ${number}`,
  state,
  isDraft: false,
  headRefName,
  baseRefName,
  headRefOid: `${'0'.repeat(38)}${String(number).padStart(2, '0')}`,
  updatedAt: '2026-12-01T00:00:00Z',
  statusCheckRollup: [],
  ...overrides
})
