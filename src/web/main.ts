// The trial's web panel: one stack, read only. Orca tells it which workspace is focused, loader.ts reads that workspace's
// stack through the plugin's worker, page.ts works out what to show, and view.ts puts it on screen.
import { createLoader, NOTHING, type Loaded } from './loader'
import { createMemory } from './memory'
import { pageOf } from './page'
import { createView } from './view'

const memory = createMemory(ownStorage())
let loaded: Loaded = NOTHING

const view = createView({
  refresh: () => loader.refresh(),
  openLink: (url) => void orca.shell?.openExternal(url),
  toggled: (open) => memory.rememberPlace(loaded.workspace ?? null, { open })
})

const loader = createLoader({
  readStack: () => orca.plugin.request('stack.get', {}),
  readPrs: ({ key, repo }) => orca.plugin.request('prs.get', { key, repo }),
  fetchOrigin: ({ key, repo }) => orca.plugin.request('stack.fetch', { key, repo }),
  recall: memory.recall,
  remember: memory.remember,
  show(next) {
    const isOtherWorkspace = next.workspace !== loaded.workspace
    loaded = next
    if (!isOtherWorkspace) return draw()
    view.restore(pageOf(loaded, Date.now()), memory.recallPlace(next.workspace ?? null))
  }
})

const draw = () => view.draw(pageOf(loaded, Date.now()))
draw()
// A "2m ago" gets older, and a slow check says what it's waiting for.
setInterval(draw, 500)

addEventListener('scrollend', () => memory.rememberPlace(loaded.workspace ?? null, { scroll: scrollY }))

// Orca sends each new listener the focused workspace first.
orca.on('workspace.changed', ({ context }) => loader.focus(context?.workspaceId ?? null))

/** Orca's browser clients give a page no storage, and even asking for it throws. */
function ownStorage(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}
