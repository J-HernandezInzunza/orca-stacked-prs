// What each workspace last showed, in the page's own storage. Orca closes the page when another sidebar tab is picked, so
// this is what lets it come back with the stack instead of an empty panel.
import type { Remembered } from './loader'

type Kept = { shown: Remembered; open?: string[]; scroll?: number }

/** Workspaces kept, newest last. */
const LIMIT = 20
/** Bump when what's kept changes shape: older notes are then ignored. */
const KEY = 'stacks:1'

export function createMemory(storage: Pick<Storage, 'getItem' | 'setItem'> | null) {
  function readAll(): [string, Kept][] {
    try {
      return JSON.parse(storage?.getItem(KEY) ?? '[]')
    } catch {
      return []
    }
  }

  function update(workspace: string | null, changes: Partial<Kept>): void {
    const id = String(workspace)
    const all = readAll()
    const kept = all.find(([key]) => key === id)?.[1]
    const next = { ...kept, ...changes }
    if (!next.shown) return
    const others = all.filter(([key]) => key !== id)
    try {
      storage?.setItem(KEY, JSON.stringify([...others, [id, next]].slice(-LIMIT)))
    } catch {
      // Full, or not allowed: the panel then opens as if for the first time.
    }
  }

  const find = (workspace: string | null) => readAll().find(([key]) => key === String(workspace))?.[1]

  return {
    recall: (workspace: string | null): Remembered | null => find(workspace)?.shown ?? null,
    remember: (workspace: string | null, { view, viewReadAt, prs, prsReadAt }: Remembered) => update(workspace, { shown: { view, viewReadAt, prs, prsReadAt } }),
    recallPlace: (workspace: string | null) => ({ open: find(workspace)?.open ?? [], scroll: find(workspace)?.scroll ?? 0 }),
    rememberPlace: (workspace: string | null, place: { open?: string[]; scroll?: number }) => update(workspace, place)
  }
}
