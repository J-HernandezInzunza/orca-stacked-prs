// The orca CLI wrapper, against a stand-in `orca` that records its args.
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { APP_CLI, findOrcaCli, markCompleted, removeWorkspace } from './orca-cli'
import { runFile } from './run'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

/** An `orca` that writes its args to args.json, prints `stdout` and exits with `code`. */
function fakeOrca(stdout: string, code = 0): { bin: string; args: () => string[] } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stacked-prs-orca-')))
  dirs.push(dir)
  const bin = join(dir, 'orca')
  const argsFile = join(dir, 'args.json')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(${JSON.stringify(stdout)})
process.exit(${code})
`
  )
  chmodSync(bin, 0o755)
  return { bin, args: () => JSON.parse(readFileSync(argsFile, 'utf8')) }
}

test("finds orca on PATH first, else Orca.app's, else none", () => {
  const has = (paths: string[]) => (p: string) => paths.includes(p)
  assert.equal(findOrcaCli({ PATH: '/a:/b' }, has(['/b/orca', APP_CLI])), '/b/orca')
  assert.equal(findOrcaCli({ PATH: '/a' }, has([APP_CLI])), APP_CLI)
  assert.equal(findOrcaCli({}, has([APP_CLI])), APP_CLI)
  assert.equal(findOrcaCli({ PATH: '/a' }, has([])), null)
})

test('marks a workspace Completed by its path', async () => {
  const orca = fakeOrca('{"ok":true}')
  assert.deepEqual(await markCompleted(runFile, orca.bin, '/wt/APP-1_2'), { ok: true })
  assert.deepEqual(orca.args(), ['worktree', 'set', '--worktree', 'path:/wt/APP-1_2', '--workspace-status', 'completed', '--json'])
})

test("a failure says why: the CLI's error message, else how it exited", async () => {
  const enveloped = fakeOrca('{"ok":false,"error":{"code":"not_found","message":"No worktree matches path:/wt/x"}}', 1)
  assert.deepEqual(await markCompleted(runFile, enveloped.bin, '/wt/x'), { ok: false, message: 'No worktree matches path:/wt/x' })
  const coded = fakeOrca(
    JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'selector_not_found', data: { nextSteps: ['No Orca workspace matched the worktree selector "path:/wt/x".', 'Valid selector forms: …'] } } }),
    1
  )
  assert.deepEqual(await markCompleted(runFile, coded.bin, '/wt/x'), { ok: false, message: 'No Orca workspace matched the worktree selector "path:/wt/x".' })
  const bare = fakeOrca('', 3)
  assert.deepEqual(await markCompleted(runFile, bare.bin, '/wt/x'), { ok: false, message: 'orca exited 3' })
  assert.deepEqual(await markCompleted(runFile, '/no/such/orca', '/wt/x'), { ok: false, message: 'orca exited 1' })
})

test('removes a workspace by its path, running its archive script, never forced', async () => {
  const orca = fakeOrca('{"ok":true,"result":{"removed":true}}')
  assert.deepEqual(await removeWorkspace(runFile, orca.bin, '/wt/APP-1_2'), { ok: true })
  assert.deepEqual(orca.args(), ['worktree', 'rm', '--worktree', 'path:/wt/APP-1_2', '--run-hooks', '--json'])
})

test("a failed archive script keeps the workspace, and says why in the script's words", async () => {
  // As Orca 1.4.284 answers a hook that exits 7.
  const message = 'Archive hook failed for worktree: /wt/x — exited 7. Nothing was stopped, deleted or deregistered. Fix the hook and retry, or delete anyway with an explicit waiver — "Delete Anyway" in the app, or --allow-failed-archive-hook on the CLI. db still attached\n\nCommand failed with exit code 7.'
  const orca = fakeOrca(
    JSON.stringify({ ok: false, error: { code: 'worktree_archive_hook_failed', message, data: { worktreePath: '/wt/x', outcome: 'exited', exitCode: 7, output: 'db still attached' } } }),
    1
  )
  assert.deepEqual(await removeWorkspace(runFile, orca.bin, '/wt/x'), { ok: false, message })
})
