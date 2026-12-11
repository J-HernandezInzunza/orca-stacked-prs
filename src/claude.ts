// Finding Claude Code, which resolves a rebase conflict when the person lets it. Worker only.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** A folder's entries; none when it can't be read. */
export type ListDir = (dir: string) => string[]

const listDir: ListDir = (dir) => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** `v22.22.3` → [22, 22, 3], for newest-first order. */
const versionParts = (name: string) => name.replace(/^v/, '').split('.').map(Number)
const newerFirst = (a: string, b: string) => {
  const [x, y] = [versionParts(a), versionParts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
  return 0
}

/**
 * Where Claude Code's installers and Node version managers put it, besides PATH. nvm keeps a global per
 * Node version, so each version's bin, newest first: it's often installed under one that isn't the default.
 */
function fallbacks(home: string | undefined, list: ListDir): string[] {
  const inHome = home
    ? [
        join(home, '.claude', 'local', 'claude'),
        join(home, '.local', 'bin', 'claude'),
        ...list(join(home, '.nvm', 'versions', 'node'))
          .sort(newerFirst)
          .map((version) => join(home, '.nvm', 'versions', 'node', version, 'bin', 'claude')),
        join(home, '.volta', 'bin', 'claude'),
        join(home, '.asdf', 'shims', 'claude'),
        join(home, '.bun', 'bin', 'claude')
      ]
    : []
  return [...inHome, '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
}

/** Asks a shell where `claude` is; null when it can't say. */
export type ShellLookup = (env: Record<string, string | undefined>) => Promise<string | null>

/**
 * Asks the person's interactive login shell, which reads the profile where nvm, volta or asdf put their
 * PATH: Orca opened from the Dock doesn't inherit it. The last line that's a path, so profile chatter
 * doesn't count. Gives up after 5 s.
 */
export const loginShellLookup: ShellLookup = (env) =>
  new Promise((resolve) => {
    execFile(env.SHELL || '/bin/zsh', ['-ilc', 'command -v claude'], { encoding: 'utf8', timeout: 5000 }, (error, stdout) => {
      const path = stdout?.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('/')).at(-1)
      resolve(error || !path ? null : path)
    })
  })

/** claude on PATH, else where it's usually installed, else where the login shell finds it; null when none exists. */
export async function findClaude(
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean = existsSync,
  shell: ShellLookup = loginShellLookup,
  list: ListDir = listDir
): Promise<string | null> {
  const onPath = (env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, 'claude'))
  const quick = [...onPath, ...fallbacks(env.HOME, list)].find((path) => exists(path))
  if (quick) return quick
  const fromShell = await shell(env)
  return fromShell && exists(fromShell) ? fromShell : null
}
