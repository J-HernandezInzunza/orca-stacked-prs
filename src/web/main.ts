// The web panel: a stack and what can be done with it, or the list of every stack. Orca says which workspace is focused,
// loader.ts and lister.ts read through the plugin's worker, runner.ts runs Restack, Push and Update, page.ts and list-page.ts
// work out what to show for all of that, and view.ts puts it on screen.
import { ownership, type Claims } from '../stack-list'
import { listPageOf } from './list-page'
import { createLister } from './lister'
import { createLoader, NOTHING, opened, stackIn, type Loaded, type Stack } from './loader'
import { createMemory } from './memory'
import { pageOf, whyNoStack } from './page'
import { createRunner } from './runner'
import { createView } from './view'

/** The longest Orca waits for an answer. A big stack takes a while to push. */
const LONGEST = { timeoutMs: 120_000 }
/** Where the panel can be, other than on a stack opened from the list. */
const HERE = 'here'
const LIST = 'list'

const memory = createMemory(ownStorage())
/** Orca's focused workspace; undefined until it has said which. */
let focused: string | null | undefined
/** What was asked for: the focused workspace's stack (the list, if it isn't on one), the list, or a stack opened from it. */
let at = HERE
/** What's on screen: the list, or the workspace or opened stack it shows. */
let shown: string | null | undefined
let loaded: Loaded = NOTHING
/** Why the list stands in for the workspace's stack. It stays until the next workspace has been read. */
let reason: string | null = null

const workspace = () => loaded.workspace ?? null
const readClaims = async () => ((await orca.storage.get('claims')) as Claims | undefined) ?? {}

function isListing(): boolean {
  if (at !== HERE) return at === LIST
  // Until git has answered for another workspace, the list stays rather than making way for a moment.
  return loaded.view ? loaded.view.kind !== 'stack' : shown === LIST && !loaded.problems.git
}

const page = () => (isListing() ? listPageOf(lister.now(), Date.now(), { reason: at === HERE ? reason : null, current: currentStack() }) : pageOf(loaded, Date.now(), runner.activityIn(workspace())))

/** The focused workspace's stack, or null without one. Undefined until it's read: Orca's own list can be behind git. */
function currentStack(): string | null | undefined {
  if (!loaded.view || loaded.workspace !== focused) return undefined
  return loaded.view.kind === 'stack' ? loaded.view.key : null
}

function draw(): void {
  const next = isListing() ? LIST : loaded.workspace
  if (next === shown) return view.draw(page())
  const wasList = shown === LIST
  shown = next
  if (next === LIST) lister.arrive()
  view.enter(page(), memory.recallPlace(next ?? null))
  if (next === LIST) void lister.check()
  else if (wasList) lister.stop()
}

function go(where: string): void {
  at = where
  memory.rememberAt(focused ?? null, at)
  // With the list up, the focused workspace is what's followed: it says where "you're here" goes.
  loader.focus(at === HERE || at === LIST ? (focused ?? null) : at)
  draw()
}

/** Does something with the stack on screen, if there is one. */
const withStack = (act: (stack: Stack) => unknown) => loaded.view?.kind === 'stack' && act(loaded.view)

const runner = createRunner({
  restack: (target) => orca.plugin.request('stack.restack', target, LONGEST),
  update: (target) => orca.plugin.request('stack.update', target, LONGEST),
  push: (target) => orca.plugin.request('stack.push', target, LONGEST),
  fix: (target) => orca.plugin.request('stack.fix', target, LONGEST),
  showTerminal: (terminalId) => orca.plugin.request('agent.focus', { terminalId }),
  othersOn: async (stack) => (ownership(stack, await readClaims()) === 'mine' ? null : (stack.authors ?? null)),
  hold: (where) => loader.hold(where),
  show: () => draw()
})

const lister = createLister({
  async readList() {
    const [{ stacks, unmatched, noBase = [] }, claims] = await Promise.all([orca.plugin.request('stacks.list'), readClaims()])
    return { stacks, unmatched, noBase, claims }
  },
  readStatus: (key) => orca.plugin.request('stacks.status', { key }),
  recall: memory.recallList,
  remember: memory.rememberList,
  show: () => draw()
})

const view = createView({
  refresh: () => (shown === LIST ? lister.refresh() : loader.refresh()),
  openLink: (url) => void orca.shell?.openExternal(url),
  act: (action) => withStack((stack) => (action === 'push' ? runner.push(workspace(), stack) : runner.start(workspace(), stack, { does: action }))),
  choose: (choice) => withStack((stack) => runner.start(workspace(), stack, choice)),
  showList: () => go(LIST),
  openStack(key, repo) {
    const { view } = loaded
    const isHere = key === currentStack() && (!repo || (view?.kind === 'stack' && view.repo === repo))
    go(isHere ? HERE : opened(key, repo))
  },
  showOlder: lister.showOlder,
  toggled: (open) => memory.rememberPlace(workspace(), { open })
})

const loader = createLoader({
  readStack: (where) => orca.plugin.request('stack.get', stackIn(where) ?? {}),
  readPrs: ({ key, repo }) => orca.plugin.request('prs.get', { key, repo }),
  readMark: (workspaceId) => orca.plugin.request('git.mark', { workspaceId }),
  fetchOrigin: ({ key, repo }) => orca.plugin.request('stack.fetch', { key, repo }),
  recall: memory.recall,
  remember: memory.remember,
  show(next) {
    const isNewer = next.viewReadAt !== loaded.viewReadAt
    loaded = next
    if (loaded.view) reason = loaded.view.kind === 'stack' ? null : whyNoStack(loaded.view)
    draw()
    // Git changed, so the list may have too.
    if (isNewer && shown === LIST) void lister.check()
  }
})

draw()
// A "2m ago" gets older, and a slow check says what it's waiting for.
setInterval(draw, 500)

// Orca doesn't say when a branch is switched or committed to, so the page looks: each second, and when you come back to it.
const look = () => document.hidden || void loader.look()
setInterval(look, 1000)
addEventListener('focus', look)

addEventListener('scrollend', () => memory.rememberPlace(shown ?? null, { scroll: scrollY }))

orca.plugin.on('stack.progress', (step) => runner.onProgress(step))
// Orca sends each new listener the focused workspace first.
orca.on('workspace.changed', ({ context }) => {
  const id = context?.workspaceId ?? null
  if (id === focused) {
    if (shown === LIST) void lister.check()
    return loader.focus(workspace())
  }
  // The panel comes back where it was closed. After that it follows the focus, whatever was opened from the list.
  const last = focused === undefined ? memory.recallAt() : null
  focused = id
  at = last?.workspace === id ? last.at : HERE
  memory.rememberAt(id, at)
  loader.focus(at === HERE || at === LIST ? id : at)
})

/** Orca's browser clients give a page no storage, and even asking for it throws. */
function ownStorage(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}
