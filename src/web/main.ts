// The web panel: one stack, and what can be done with it. Orca says which workspace is focused, loader.ts reads its stack
// through the plugin's worker, runner.ts runs Restack, Push and Update, page.ts works out what to show for all of that, and
// view.ts puts it on screen.
import { ownership, type Claims } from '../stack-list'
import { createLoader, NOTHING, type Loaded, type Stack } from './loader'
import { createMemory } from './memory'
import { pageOf } from './page'
import { createRunner } from './runner'
import { createView } from './view'

/** The longest Orca waits for an answer. A big stack takes a while to push. */
const LONGEST = { timeoutMs: 120_000 }

const memory = createMemory(ownStorage())
let loaded: Loaded = NOTHING
const workspace = () => loaded.workspace ?? null
const page = () => pageOf(loaded, Date.now(), runner.activityIn(workspace()))
const draw = () => view.draw(page())
/** Does something with the stack on screen, if there is one. */
const withStack = (act: (stack: Stack) => unknown) => loaded.view?.kind === 'stack' && act(loaded.view)

const runner = createRunner({
  restack: (target) => orca.plugin.request('stack.restack', target, LONGEST),
  update: (target) => orca.plugin.request('stack.update', target, LONGEST),
  push: (target) => orca.plugin.request('stack.push', target, LONGEST),
  fix: (target) => orca.plugin.request('stack.fix', target, LONGEST),
  showTerminal: (terminalId) => orca.plugin.request('agent.focus', { terminalId }),
  async othersOn(stack) {
    const claims = (await orca.storage.get('claims')) as Claims | undefined
    return ownership(stack, claims ?? {}) === 'mine' ? null : (stack.authors ?? null)
  },
  hold: (where) => loader.hold(where),
  show: () => draw()
})

const view = createView({
  refresh: () => loader.refresh(),
  openLink: (url) => void orca.shell?.openExternal(url),
  act: (action) => withStack((stack) => (action === 'push' ? runner.push(workspace(), stack) : runner.start(workspace(), stack, { does: action }))),
  choose: (choice) => withStack((stack) => runner.start(workspace(), stack, choice)),
  toggled: (open) => memory.rememberPlace(workspace(), { open })
})

const loader = createLoader({
  readStack: () => orca.plugin.request('stack.get', {}),
  readPrs: ({ key, repo }) => orca.plugin.request('prs.get', { key, repo }),
  readMark: (workspaceId) => orca.plugin.request('git.mark', { workspaceId }),
  fetchOrigin: ({ key, repo }) => orca.plugin.request('stack.fetch', { key, repo }),
  recall: memory.recall,
  remember: memory.remember,
  show(next) {
    const isOtherWorkspace = next.workspace !== loaded.workspace
    loaded = next
    if (isOtherWorkspace) view.restore(page(), memory.recallPlace(workspace()))
    else draw()
  }
})

draw()
// A "2m ago" gets older, and a slow check says what it's waiting for.
setInterval(draw, 500)

// Orca doesn't say when a branch is switched or committed to, so the page looks: each second, and when you come back to it.
const look = () => document.hidden || void loader.look()
setInterval(look, 1000)
addEventListener('focus', look)

addEventListener('scrollend', () => memory.rememberPlace(workspace(), { scroll: scrollY }))

orca.plugin.on('stack.progress', (step) => runner.onProgress(step))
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
