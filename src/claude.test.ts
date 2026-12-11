// Finding Claude Code, the way gh is found: PATH first, then where it's usually installed.
import { assert, test } from 'orca/testing'
import { findClaude } from './claude'

test('claude on PATH wins, then the usual install places, else none', () => {
  const env = { PATH: '/a:/b', HOME: '/home/jo' }
  assert.equal(findClaude(env, (p) => p === '/b/claude' || p === '/opt/homebrew/bin/claude'), '/b/claude')
  assert.equal(findClaude(env, (p) => p === '/home/jo/.claude/local/claude'), '/home/jo/.claude/local/claude')
  assert.equal(findClaude(env, (p) => p === '/home/jo/.local/bin/claude'), '/home/jo/.local/bin/claude')
  assert.equal(findClaude(env, (p) => p === '/opt/homebrew/bin/claude'), '/opt/homebrew/bin/claude')
  assert.equal(findClaude(env, () => false), null)
  assert.equal(findClaude({}, (p) => p === '/usr/local/bin/claude'), '/usr/local/bin/claude', 'no PATH or HOME: the fixed places still count')
})
