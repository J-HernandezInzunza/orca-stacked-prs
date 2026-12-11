// Orca's plugin API can't set a workspace's board status or remove one, so both run the `orca` CLI. Every call to it lives here (see AGENTS.md): an Orca update that changes the CLI breaks only this.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Runner } from './run'

/** Where Orca.app keeps its CLI, for a worker whose PATH doesn't name it. */
export const APP_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'

/** The orca CLI on PATH, else Orca.app's own; null when neither exists. */
export function findOrcaCli(env: Record<string, string | undefined>, exists: (path: string) => boolean = existsSync): string | null {
  for (const dir of (env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'orca')
    if (exists(candidate)) return candidate
  }
  return exists(APP_CLI) ? APP_CLI : null
}

export type CliResult = { ok: true } | { ok: false; message: string }

/** Moves the workspace at `path` to Completed on Orca's board. Doing it twice is harmless. */
export async function markCompleted(run: Runner, bin: string, path: string): Promise<CliResult> {
  const result = await run(bin, ['worktree', 'set', '--worktree', `path:${path}`, '--workspace-status', 'completed', '--json'])
  if (result.code === 0) return { ok: true }
  return { ok: false, message: errorMessage(result.stdout) ?? (result.stderr || `orca exited ${result.code}`) }
}

/**
 * Removes the workspace at `path`, running the repo's archive script first. A failing script blocks the
 * removal and its output comes back as the message. Never forced, and the branch stays for Close out.
 */
export async function removeWorkspace(run: Runner, bin: string, path: string): Promise<CliResult> {
  const result = await run(bin, ['worktree', 'rm', '--worktree', `path:${path}`, '--run-hooks', '--json'])
  if (result.code === 0) return { ok: true }
  return { ok: false, message: errorMessage(result.stdout) ?? (result.stderr || `orca exited ${result.code}`) }
}

type ErrorEnvelope = { error?: { code?: unknown; message?: unknown; data?: { nextSteps?: unknown } } }

/**
 * The readable part of the CLI's `--json` error envelope, when stdout is one. Some errors' message is
 * just their code (`selector_not_found`); their first next step says it in words.
 */
function errorMessage(stdout: string): string | null {
  let parsed: ErrorEnvelope
  try {
    parsed = JSON.parse(stdout) as ErrorEnvelope
  } catch {
    return null
  }
  const error = parsed.error
  if (!error || typeof error.message !== 'string') return null
  const steps = error.data?.nextSteps
  const firstStep = Array.isArray(steps) && typeof steps[0] === 'string' ? steps[0] : null
  if (error.message === error.code && firstStep) return firstStep
  return error.message
}
