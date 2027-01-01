// Stack branch names, `<KEY>_<n>`, and the base's setting: what both the worker and the panel need, with
// no Node imports.

/** The git config key that names a repo's base branch when the automatic pick is wrong (`resolveBase`). */
export const BASE_CONFIG = 'stacked-prs.base'
export const SET_BASE = `Set it in the repo: git config ${BASE_CONFIG} <branch>`

/** `PROJ-1_2` → { key: 'PROJ-1', position: 2 }; null when there's no integer `_N` suffix. */
export function parseStackBranch(branch: string): { key: string; position: number } | null {
  const match = /^(.+)_(\d+)$/.exec(branch)
  return match ? { key: match[1], position: Number(match[2]) } : null
}

/** Where the plugin rebases a stack that isn't checked out, in the repo's main folder: see aside.ts. */
export const ASIDE = ['.claude', 'worktrees', 'stacked-prs']
/** Whether a worktree is one of those: a branch in it isn't checked out in a workspace of yours. */
export const isAside = (path: string) => path.split(/[\\/]/).join('/').includes(`/${ASIDE.join('/')}/`)
