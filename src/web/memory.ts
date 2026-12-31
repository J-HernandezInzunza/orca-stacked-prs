// What each workspace last showed, in the page's own storage. Orca closes the page when another sidebar tab is picked, so
// this is what lets it come back with the stack instead of an empty panel.
import type { Closing } from './closer'
import type { RememberedList } from './lister'
import type { Remembered } from './loader'

type Kept = { shown?: Remembered; open?: string[]; scroll?: number }

/** Workspaces kept, newest last. */
const LIMIT = 20
/** Bump when what's kept changes shape: older notes are then ignored. */
const KEY = 'stacks:1'
const LIST_KEY = 'list:1'
const PLACE_KEY = 'place:1'
const CLOSING_KEY = 'closing:1'

export function createMemory(storage: Pick<Storage, 'getItem' | 'setItem'> | null) {
  function read<T>(key: string): T | null {
    try {
      return JSON.parse(storage?.getItem(key) ?? 'null')
    } catch {
      return null
    }
  }

  function write(key: string, value: unknown): void {
    try {
      storage?.setItem(key, JSON.stringify(value))
    } catch {
      // Full, or not allowed: the panel then opens as if for the first time.
    }
  }

  function readAll(): [string, Kept][] {
    return read(KEY) ?? []
  }

  function update(workspace: string | null, changes: Partial<Kept>): void {
    const id = String(workspace)
    const all = readAll()
    const kept = all.find(([key]) => key === id)?.[1]
    const next = { ...kept, ...changes }
    const others = all.filter(([key]) => key !== id)
    write(KEY, [...others, [id, next]].slice(-LIMIT))
  }

  const find = (workspace: string | null) => readAll().find(([key]) => key === String(workspace))?.[1]

  return {
    recall: (workspace: string | null): Remembered | null => find(workspace)?.shown ?? null,
    remember: (workspace: string | null, { view, viewReadAt, prs, prsReadAt }: Remembered) => update(workspace, { shown: { view, viewReadAt, prs, prsReadAt } }),
    /** The base of the stack that was shown last: likely the next one's too, before Orca has said which that is. */
    recallBase(): string | null {
      const bases = readAll().map(([, { shown }]) => (shown?.view?.kind === 'stack' ? shown.view.defaultBranch : null))
      return bases.reverse().find((base) => base) ?? null
    },
    recallPlace: (workspace: string | null) => ({ open: find(workspace)?.open ?? [], scroll: find(workspace)?.scroll ?? 0 }),
    rememberPlace: (workspace: string | null, place: { open?: string[]; scroll?: number }) => update(workspace, place),
    recallList: () => read<RememberedList>(LIST_KEY),
    rememberList: ({ found, foundAt, prs, placedBy, isOlderOpen }: RememberedList) => write(LIST_KEY, { found, foundAt, prs, placedBy, isOlderOpen }),
    /** Where the panel was in a workspace when it closed: the list, or a stack opened from it. */
    recallAt: () => read<{ workspace: string | null; at: string }>(PLACE_KEY),
    rememberAt: (workspace: string | null, at: string) => write(PLACE_KEY, { workspace, at }),
    recallClosing: () => read<Closing>(CLOSING_KEY),
    rememberClosing: (closing: Closing | null) => write(CLOSING_KEY, closing)
  }
}
