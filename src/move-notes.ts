// Notes in the repo's git dir of moves that are under way (move.ts), so that one that was cut off can be finished.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
import { isAlive } from './aside'
import type { Git } from './stack'

/** A workspace on `branch`, which goes from one commit to another. */
export type MovingWorkspace = { path: string; branch: string; from: string; to: string }

/** The moves of this process that are still at it. */
const moving = new Set<string>()
let count = 0
const notesIn = async (git: Git, repo: string) => join((await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout, 'stacked-prs-moves')

/** Returns what closes it: a note that isn't done stays. */
export async function writeNote(git: Git, repo: string, workspaces: MovingWorkspace[]): Promise<(how: { isDone: boolean }) => void> {
  if (!workspaces.length) return () => {}
  const home = await notesIn(git, repo)
  const name = `${process.pid}-${++count}.json`
  moving.add(name)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, name), JSON.stringify(workspaces))
  return ({ isDone }) => {
    moving.delete(name)
    if (isDone) removeNote(home, name)
  }
}

function readNote(path: string): MovingWorkspace[] {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // Cut off while it was being written, so before anything moved.
    return []
  }
}

function removeNote(home: string, name: string) {
  rmSync(join(home, name), { force: true })
  // Another move can have its note in there.
  if (!readdirSync(home).length) rmdirSync(home)
}

/** The workspaces of each move that was cut off, and how to drop its note once they're put right. */
export async function cutOffMoves(git: Git, repo: string): Promise<{ workspaces: MovingWorkspace[]; drop: () => void }[]> {
  const home = await notesIn(git, repo)
  if (!existsSync(home)) return []
  const names = readdirSync(home).filter((name) => !isMoving(home, name))
  return names.map((name) => ({ workspaces: readNote(join(home, name)), drop: () => removeNote(home, name) }))
}

function isMoving(home: string, name: string): boolean {
  const pid = Number.parseInt(name)
  if (pid === process.pid) return moving.has(name)
  // After a restart of the computer, another program can have its number.
  const startedAt = Date.now() - uptime() * 1000
  return isAlive(pid) && statSync(join(home, name)).mtimeMs > startedAt
}
