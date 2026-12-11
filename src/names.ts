// Stack branch names, `<KEY>_<n>`: the one rule both the worker and the panel need, with no Node imports.

/** `PROJ-1_2` → { key: 'PROJ-1', position: 2 }; null when there's no integer `_N` suffix. */
export function parseStackBranch(branch: string): { key: string; position: number } | null {
  const match = /^(.+)_(\d+)$/.exec(branch)
  return match ? { key: match[1], position: Number(match[2]) } : null
}
