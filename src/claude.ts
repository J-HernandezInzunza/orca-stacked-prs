// Finding Claude Code, which resolves a rebase conflict when the person lets it. Worker only.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Where Claude Code's installers put it, besides PATH (the worker may not get the shell's PATH). */
const fallbacks = (home: string | undefined) => [
  ...(home ? [join(home, '.claude', 'local', 'claude'), join(home, '.local', 'bin', 'claude')] : []),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude'
]

/** claude on PATH, else where it's usually installed; null when none exists. */
export function findClaude(env: Record<string, string | undefined>, exists: (path: string) => boolean = existsSync): string | null {
  const onPath = (env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, 'claude'))
  return [...onPath, ...fallbacks(env.HOME)].find((path) => exists(path)) ?? null
}
