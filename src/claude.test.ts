// Finding Claude Code, the way gh is found: PATH first, then where it's usually installed, then the
// version managers' folders (nvm keeps a global per Node version), then the login shell, since Orca opened
// from the Dock doesn't get the PATH they set up.
import { assert, test } from 'orca/testing'
import { findClaude } from './claude'

const noShell = async () => null

test('claude on PATH wins, then the usual install places', async () => {
  const env = { PATH: '/a:/b', HOME: '/home/jo' }
  assert.equal(await findClaude(env, (p) => p === '/b/claude' || p === '/opt/homebrew/bin/claude', noShell), '/b/claude')
  assert.equal(await findClaude(env, (p) => p === '/home/jo/.claude/local/claude', noShell), '/home/jo/.claude/local/claude')
  assert.equal(await findClaude(env, (p) => p === '/home/jo/.local/bin/claude', noShell), '/home/jo/.local/bin/claude')
  assert.equal(await findClaude(env, (p) => p === '/opt/homebrew/bin/claude', noShell), '/opt/homebrew/bin/claude')
  assert.equal(await findClaude({}, (p) => p === '/usr/local/bin/claude', noShell), '/usr/local/bin/claude', 'no PATH or HOME: the fixed places still count')
})

test("then the login shell's answer, only when nothing else is found, and only if it exists", async () => {
  const nvm = '/home/jo/.nvm/versions/node/v22/bin/claude'
  let asked = 0
  const shell = async () => (asked++, nvm)
  assert.equal(await findClaude({ PATH: '/usr/bin' }, (p) => p === nvm, shell), nvm, 'what nvm put on the shell PATH')
  assert.equal(await findClaude({ PATH: '/b' }, (p) => p === '/b/claude' || p === nvm, shell), '/b/claude')
  assert.equal(asked, 1, 'the shell is asked only when the quick places come up empty')
  assert.equal(await findClaude({}, () => false, shell), null, "an answer that isn't a file is none")
  assert.equal(await findClaude({}, () => false, noShell), null, 'no shell answer, none')
})

test("nvm's Node versions, newest first, and volta, asdf and bun, before the shell is asked", async () => {
  const home = '/home/jo'
  const versions = (dir: string) => (dir === '/home/jo/.nvm/versions/node' ? ['v18.20.0', 'v22.22.3', 'v24.22.1', 'v9.0.0'] : [])
  const at = (...found: string[]) => (p: string) => found.includes(p)
  const v22 = '/home/jo/.nvm/versions/node/v22.22.3/bin/claude'
  let asked = 0
  const shell = async () => (asked++, null)
  assert.equal(await findClaude({ HOME: home }, at(v22), shell, versions), v22, "installed under a Node that isn't the default")
  assert.equal(
    await findClaude({ HOME: home }, at(v22, '/home/jo/.nvm/versions/node/v24.22.1/bin/claude'), shell, versions),
    '/home/jo/.nvm/versions/node/v24.22.1/bin/claude',
    'the newest version that has it'
  )
  for (const dir of ['.volta/bin', '.asdf/shims', '.bun/bin']) {
    assert.equal(await findClaude({ HOME: home }, at(`/home/jo/${dir}/claude`), shell, () => []), `/home/jo/${dir}/claude`, dir)
  }
  assert.equal(asked, 0, 'all found without a shell')
})
