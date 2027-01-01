// The web panel: a stack and what can be done with it, or the list of every stack. Orca says which workspace is focused,
// loader.ts and lister.ts read through the plugin's worker, runner.ts runs Restack, Push and Update, page.ts and list-page.ts
// work out what to show for all of that, and view.ts puts it on screen.
import { ownership, type Claims } from '../stack-list'
import { createAccounts } from './accounts'
import { accountsPageOf } from './accounts-page'
import { createFollower, whyWait, type Agents } from './agent'
import { roomFor, sayWhy, type ButtonAction } from './buttons'
import { createCloser } from './closer'
import { closingPageOf, REMOVE } from './closing-page'
import { listPageOf } from './list-page'
import { createLister } from './lister'
import { createLoader, NOTHING, opened, stackIn, type Loaded, type Stack } from './loader'
import { createMemory } from './memory'
import { pageOf, whyNoStack, type Helping, type Page } from './page'
import { createRunner } from './runner'
import { createView } from './view'

/** The longest Orca waits for an answer. A big stack takes a while to push. */
const LONGEST = { timeoutMs: 120_000 }
/** Where the panel can be, other than on a stack opened from the list. */
const HERE = 'here'
const LIST = 'list'
const CLOSING = 'closing'
const ACCOUNTS = 'accounts'

const memory = createMemory(ownStorage())
/** Orca's focused workspace; undefined until it has said which. */
let focused: string | null | undefined
/** What was asked for: the focused workspace's stack (the list, if it isn't on one), the list, or a stack opened from it. */
let at = HERE
/** What's on screen: the list, or the workspace or opened stack it shows. */
let shown: string | null | undefined
/** Where Back goes from the close-out page, and from Bitbucket and Jira. */
let beforeClosing = HERE
let beforeAccounts = HERE
let loaded: Loaded = NOTHING
/** Why the list stands in for the workspace's stack. It stays until the next workspace has been read. */
let reason: string | null = null

const workspace = () => loaded.workspace ?? null
/** What was said about shared stacks. Today's panel keeps them in the same place, so they're read each time a stack is. */
let claims: Claims = {}
const readClaims = async () => (claims = ((await orca.storage.get('claims')) as Claims | undefined) ?? {})
async function setClaim(key: string, claim: Claims[string] | null): Promise<void> {
  const { [key]: _, ...others } = await readClaims()
  claims = claim ? { ...others, [key]: claim } : others
  draw()
  await orca.storage.set('claims', claims)
}

function isListing(): boolean {
  if (at !== HERE) return at === LIST
  // Until git has answered for another workspace, the list stays rather than making way for a moment.
  return loaded.view ? loaded.view.kind !== 'stack' : shown === LIST && !loaded.problems.git
}

function page(): Page {
  const closing = closer.now()
  if (at === ACCOUNTS) return accountsPageOf(accounts.now(), Date.now())
  if (at === CLOSING && closing) return closingPageOf(closing, Date.now())
  if (isListing()) return listPageOf(lister.now(), Date.now(), { reason: at === HERE ? reason : null, current: currentStack() })
  return pageOf(loaded, Date.now(), runner.activityIn(workspace()), claims, helping())
}

/** Claude Code on the shown stack's conflict, and what it has to say. */
function helping(): Helping {
  const stack = loaded.view
  return stack?.kind === 'stack' ? { agent: follower.on(stack), result: follower.resultOn(stack) } : { agent: null, result: null }
}

/** The focused workspace's stack, or null without one. Undefined until it's read: Orca's own list can be behind git. */
function currentStack(): string | null | undefined {
  if (!loaded.view || loaded.workspace !== focused) return undefined
  return loaded.view.kind === 'stack' ? loaded.view.key : null
}

function draw(): void {
  const next = at === CLOSING || at === ACCOUNTS ? at : isListing() ? LIST : loaded.workspace
  if (next === shown) return view.draw(page())
  const wasList = shown === LIST
  shown = next
  if (next === LIST) lister.arrive()
  view.enter(page(), memory.recallPlace(next ?? null))
  if (next === LIST) void lister.check()
  else if (wasList) lister.stop()
  if (next === ACCOUNTS) accounts.check()
}

function go(where: string): void {
  if (at === CLOSING) closer.leave()
  at = where
  memory.rememberAt(focused ?? null, at)
  // With the list up, that's the focused workspace: it says where "you're here" goes.
  loader.focus(followed())
  draw()
  // Another account reads other PRs, and another team has other links.
  if (accounts.takeChange()) refresh()
}

/** What the loader reads: an opened stack, or whatever is focused. */
const followed = () => (stackIn(at) ? at : (focused ?? null))
function refresh(): void {
  if (shown === LIST) return lister.refresh()
  loader.refresh()
  withStack((stack) => follower.look(stack, true))
}

function showAccounts(): void {
  beforeAccounts = at
  go(ACCOUNTS)
}

function closeOut({ key, repo }: Stack, mode?: 'forget'): void {
  if (runner.activityIn(workspace()).running) return
  beforeClosing = at
  closer.open({ key, repo, mode })
  at = CLOSING
  draw()
}

/** From here on the stack is held by its key: Close out moves the workspace off its branch, so the focus stops naming it. */
function runClosing({ key, repo }: { key: string; repo: string }): void {
  beforeClosing = opened(key, repo)
  memory.rememberAt(focused ?? null, beforeClosing)
  loader.focus(beforeClosing)
  closer.run()
}

/** Does something with the stack on screen, if there is one. */
const shownButton = (action: ButtonAction) => {
  const { buttons } = page()
  return Array.isArray(buttons) ? buttons.find((button) => button.action === action) : undefined
}
const withStack = (act: (stack: Stack) => unknown) => loaded.view?.kind === 'stack' && act(loaded.view)

const runner = createRunner({
  restack: (target) => orca.plugin.request('stack.restack', target, LONGEST),
  update: (target) => orca.plugin.request('stack.update', target, LONGEST),
  push: (target) => orca.plugin.request('stack.push', target, LONGEST),
  retarget: (target) => orca.plugin.request('pr.retarget', target, LONGEST),
  fix: (target) => orca.plugin.request('stack.fix', target, LONGEST),
  resolve: (target) => orca.plugin.request('agent.resolve', target, LONGEST),
  giveUp: (target) => orca.plugin.request('agent.giveUp', target, LONGEST),
  follow: (where, stack, agent) => follower.follow(where, stack, agent),
  othersOn: async (stack) => (ownership(stack, await readClaims()) === 'mine' ? null : (stack.authors ?? null)),
  hold: (where) => loader.hold(where),
  show: () => draw()
})

const follower = createFollower({
  recall: async () => (await orca.storage.get('agents')) as Agents | undefined,
  remember: (agents) => orca.storage.set('agents', agents),
  readStack: (target) => orca.plugin.request('stack.get', target),
  isClean: async (target) => (await orca.plugin.request('repo.clean', target)).clean,
  ask: (target) => orca.plugin.request('agent.alive', target),
  showTerminal: (terminalId) => orca.plugin.request('agent.focus', { terminalId }),
  closeTerminal: (target) => orca.plugin.request('agent.close', target),
  giveUp: (target) => orca.plugin.request('agent.giveUp', target, LONGEST),
  changed: () => at !== CLOSING && loader.focus(followed()),
  show: () => draw()
})

const closer = createCloser({
  check: (input) => orca.plugin.request('closeout.check', input, LONGEST),
  complete: (input) => orca.plugin.request('closeout.complete', input, LONGEST),
  release: (input) => orca.plugin.request('closeout.release', input, LONGEST),
  remove: (copy) => orca.plugin.request('closeout.delete', copy, LONGEST),
  hold: () => loader.hold(workspace()),
  forgetClaim: (key) => void setClaim(key, null),
  remember: memory.rememberClosing,
  show: () => draw()
})

const accounts = createAccounts({
  readStatus: () => orca.plugin.request('bitbucket.status'),
  connect: (account) => orca.plugin.request('bitbucket.connect', account),
  disconnect: () => orca.plugin.request('bitbucket.disconnect'),
  readTeam: () => orca.storage.get('jiraTeam'),
  saveTeam: async (team) => void (await orca.storage.set('jiraTeam', team)),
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
  refresh: () => (shown === CLOSING ? closer.recheck() : shown === ACCOUNTS ? accounts.check() : refresh()),
  openLink: (url) => void orca.shell?.openExternal(url),
  act(action) {
    const closing = closer.now()
    if (action === 'run') closing && runClosing(closing)
    else if (action === 'list') go(LIST)
    else if (action === 'back') go(at === ACCOUNTS ? beforeAccounts : beforeClosing)
    else withStack((stack) => {
      const button = shownButton(action)
      const agent = follower.on(stack)
      if (button?.blocked && agent && whyWait(agent)) follower.tell(agent)
      else if (button?.blocked && !button.hasWayOn) runner.say(workspace(), stack, sayWhy(button))
      else if (button?.blocked) void runner.start(workspace(), stack, { does: 'push' })
      else if (action === 'close-out') closeOut(stack)
      else if (action === 'push') void runner.push(workspace(), stack)
      else void runner.start(workspace(), stack, { does: action })
    })
  },
  choose(choice) {
    if (shown === ACCOUNTS) accounts.dismiss()
    else if (shown === CLOSING || choice.does === 'carry-on' || choice.does === 'delete-anyway') closer.choose(choice)
    else withStack((stack) => {
      const agent = follower.on(stack)
      if (!agent || runner.activityIn(workspace()).result) return runner.start(workspace(), stack, choice)
      if (choice.does === 'check-agent') loader.refresh()
      return follower.choose(agent, choice)
    })
  },
  own: (step) => withStack((stack) => (step === 'forget' ? closeOut(stack, 'forget') : setClaim(stack.key, step === 'undo' ? null : step))),
  tick: (id, isOn) => (id === REMOVE ? closer.setRemove(isOn) : closer.tick(id, isOn)),
  press: (id) => closer.askAnyway(id),
  showAccounts,
  connect: accounts.connect,
  disconnect: accounts.disconnect,
  saveTeam: accounts.saveTeam,
  showList: () => go(LIST),
  openStack(key, repo) {
    const { view } = loaded
    const isHere = key === currentStack() && (!repo || (view?.kind === 'stack' && view.repo === repo))
    go(isHere ? HERE : opened(key, repo))
  },
  showOlder: lister.showOlder,
  toggled: (open) => memory.rememberPlace(workspace(), { open })
}, roomFor(memory.recallBase()))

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
    if (isNewer) {
      void readClaims().then(draw)
      withStack(follower.look)
    }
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
// A terminal that's closed says nothing, and nor does a tree that's clean again.
setInterval(() => withStack(follower.look), 10_000)

addEventListener('scrollend', () => memory.rememberPlace(shown ?? null, { scroll: scrollY }))

orca.plugin.on('closeout.progress', (step) => closer.onProgress(step))
orca.on('agent.status.changed', (event) => follower.onStatus(event))
orca.plugin.on('stack.progress', (step) => runner.onProgress(step))
// Orca sends each new listener the focused workspace first.
orca.on('workspace.changed', ({ context }) => {
  const id = context?.workspaceId ?? null
  if (id === focused) {
    if (shown === LIST) void lister.check()
    return loader.focus(workspace())
  }
  // Close out may remove the focused workspace itself. What it did, and how to put it back, stays until someone leaves.
  if (closer.now()?.run) return void (focused = id)
  // Nor does a half-typed token go because another workspace was looked at.
  if (at === ACCOUNTS && focused !== undefined) return void (focused = id)
  // The panel comes back where it was closed. After that it follows the focus, whatever was opened from the list.
  const left = focused === undefined ? memory.recallClosing() : null
  if (left) {
    focused = id
    at = CLOSING
    beforeClosing = opened(left.key, left.repo)
    loader.focus(beforeClosing)
    return closer.resume(left)
  }
  const last = focused === undefined ? memory.recallAt() : null
  if (at === CLOSING) closer.leave()
  focused = id
  at = last?.workspace === id ? last.at : HERE
  memory.rememberAt(id, at)
  loader.focus(followed())
})

/** Orca's browser clients give a page no storage, and even asking for it throws. */
function ownStorage(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}
