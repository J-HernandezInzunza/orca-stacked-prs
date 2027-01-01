// Stands in for Orca when the web panel runs in a plain browser (`npm run web`, and its checks): it answers from the
// showcase's invented machine, as late or as badly as it's told. The address says how it starts, like
// ?stack=APP-51&theme=dark&wait=60,700,900, and `stage` in the page's console changes it from there.
import type { DeleteCopy } from '../protocol'
import type { ProgressEvent } from '../restack'
import { showcase } from './showcase'

type Request = 'agent.resolve' | 'agent.alive' | 'agent.focus' | 'agent.close' | 'repo.clean' | 'pr.retarget' | 'bitbucket.status' | 'bitbucket.connect' | 'bitbucket.disconnect' | 'closeout.check' | 'closeout.complete' | 'closeout.release' | 'closeout.delete' | 'git.mark' | 'stacks.list' | 'stacks.status' | 'stack.get' | 'prs.get' | 'stack.fetch' | 'stack.restack' | 'stack.update' | 'stack.push' | 'stack.fix'
/** What happened to the stack since: it's done to the answers, so git and the PRs agree. */
type Twist = 'base-moved' | 'long-base' | 'conflict' | 'long-names' | 'fourteen-branches' | 'bottom-landed' | 'ci-passed' | 'signed-out' | 'restacked' | 'middle-behind' | 'pushed' | 'shared' | 'theirs' | 'wrong-target' | 'merged-into' | 'on-the-lowest' | 'not-checked-out' | 'APP-57-merged' | 'one-declined' | 'one-kept'

/** Orca's own neutral colors. */
const THEMES = {
  light: { background: '#fff', card: '#fff', foreground: '#0a0a0a', muted: '#f5f5f5', 'muted-foreground': '#696969', accent: '#f5f5f5', border: '#e5e5e5', ring: '#a1a1a1' },
  dark: { background: '#0a0a0a', card: '#171717', foreground: '#f0f0f0', muted: '#262626', 'muted-foreground': '#acacac', accent: '#404040', border: 'rgb(255 255 255 / 0.07)', ring: '#737373' }
}

const address = new URLSearchParams(location.search)
const [git, prs, origin] = (address.get('wait') ?? '60,700,900').split(',').map(Number)

const stage = {
  /** The focused workspace's stack; null when it isn't on one. */
  stack: address.get('stack') === 'none' ? null : (address.get('stack') ?? 'APP-51'),
  /** How long each answer takes, in ms. */
  wait: { 'agent.resolve': 900, 'agent.alive': 40, 'agent.focus': 20, 'agent.close': 150, 'repo.clean': 30, 'pr.retarget': 500, 'bitbucket.status': 500, 'bitbucket.connect': 700, 'bitbucket.disconnect': 200, 'closeout.check': 900, 'closeout.complete': 200, 'closeout.release': 400, 'closeout.delete': 300, 'git.mark': 10, 'stacks.list': git, 'stacks.status': prs, 'stack.get': git, 'prs.get': prs, 'stack.fetch': origin, 'stack.restack': 700, 'stack.update': 900, 'stack.push': 700, 'stack.fix': 500 } as Record<Request, number>,
  /** The requests that fail, with what they say. */
  fail: Object.fromEntries((address.get('fail') ?? '').split(',').map((name) => [name, 'no network'])) as Partial<Record<Request, string>>,
  twists: new Set((address.get('twists') ?? '').split(',').filter(Boolean) as Twist[]),
  /** What the next action answers, instead of that it went well. */
  answer: null as unknown,
  /** Claude Code's terminal, once a conflict was handed to it: what Orca says of it, or `closed`. */
  claude: null as null | 'working' | 'waiting' | 'done' | 'closed',
  /** The terminals the page went to. */
  visited: [] as string[],
  /** Links the page asked Orca to open. */
  opened: [] as string[],

  focus(stack: string | null): void {
    stage.stack = stack
    workspace = `workspace of ${stack}`
    tell('workspace.changed', focused())
  },
  /** Claude Code gets somewhere: Orca says so, unless its terminal was just closed. */
  setClaude(state: 'working' | 'waiting' | 'done' | 'closed'): void {
    stage.claude = state
    if (state !== 'closed') tell('agent.status.changed', { terminalId: 'claude-1', state })
  },
  setTheme(theme: 'light' | 'dark'): void {
    const root = document.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(theme)
    for (const [name, value] of Object.entries(THEMES[theme])) root.style.setProperty(`--orca-${name}`, value)
    tell('theme', { theme })
  }
}

const stored = new Map<string, unknown>([['jiraTeam', 'acme']])
let workspace = `workspace of ${stage.stack}`
const listeners = new Map<string, Set<(payload: unknown) => void>>()
const tell = (event: string, payload: unknown) => listeners.get(event)?.forEach((listener) => listener(payload))
const focused = () => ({ context: { workspaceId: workspace, branch: null, displayName: stage.stack, terminals: [] } })

const orca = {
  on(event: string, listener: (payload: unknown) => void) {
    if (!listeners.has(event)) listeners.set(event, new Set())
    listeners.get(event)!.add(listener)
    // Orca sends a new listener the focused workspace first.
    if (event === 'workspace.changed') queueMicrotask(() => listener(focused()))
    return { dispose: () => listeners.get(event)!.delete(listener) }
  },
  plugin: {
    async request(name: Request, input: unknown) {
      const problem = stage.fail[name]
      if (name.startsWith('closeout.') && !problem) return closeOut(name, input as DeleteCopy)
      if (name.startsWith('bitbucket.') && !problem) return account(name)
      if ((name.startsWith('agent.') || name === 'repo.clean') && !problem) return claude(name, input as { terminalId: string })
      if (name in ACTIONS && !problem) return act(name as keyof typeof ACTIONS)
      // Setting `stage.stack` alone is a branch switched in the same workspace, which Orca says nothing about.
      const answer = name === 'git.mark' ? [stage.stack, ...stage.twists].join() : (showcase(stage.stack, { bitbucket: !stage.twists.has('signed-out') }).requests![name] as unknown)
      const result = twisted(name, typeof answer === 'function' ? answer(asked(input)) : answer)
      await new Promise((resolve) => setTimeout(resolve, stage.wait[name]))
      if (problem) throw new Error(problem)
      return result
    },
    on(event: string, listener: (payload: unknown) => void) {
      orca.on(event, listener)
    }
  },
  storage: { get: async (name: string) => stored.get(name), set: async (name: string, value: unknown) => void stored.set(name, value) },
  shell: {
    async openExternal(url: string) {
      stage.opened.push(url)
      return { opened: true }
    }
  }
}

/** Claude Code in a terminal: it's started, asked after, shown and closed. */
async function claude(name: Request, { terminalId }: { terminalId: string }): Promise<unknown> {
  if (name === 'agent.resolve') tell('stack.progress', { branch: 'APP-51_3', phase: 'rebasing' })
  await new Promise((resolve) => setTimeout(resolve, stage.wait[name]))
  if (name === 'repo.clean') return { clean: true }
  if (name === 'agent.alive') return { alive: stage.claude !== 'closed', state: stage.claude ?? undefined }
  if (name === 'agent.focus') return { focused: !!stage.visited.push(terminalId) }
  stage.claude = name === 'agent.close' ? 'closed' : 'working'
  if (name === 'agent.close') return { closed: true }
  return { ...CONFLICT, claude: undefined, agent: { terminalId: 'claude-1', branches: ['APP-51_3'], workspaceId: workspace } }
}

/** Bitbucket's account: connecting and disconnecting take effect, unless `stage.answer` says otherwise. */
async function account(name: Request): Promise<unknown> {
  await new Promise((resolve) => setTimeout(resolve, stage.wait[name]))
  const { answer } = stage
  stage.answer = null
  if (answer) return answer
  if (name === 'bitbucket.connect') stage.twists.delete('signed-out')
  if (name === 'bitbucket.disconnect') stage.twists.add('signed-out')
  if (name !== 'bitbucket.status') return { ok: true }
  return stage.twists.has('signed-out') ? { state: 'signed-out' } : { state: 'connected', email: 'sam@example.com' }
}

/** `twists=conflict`: what Restack runs into, until it's resolved. */
const CONFLICT = { kind: 'conflict', detail: '', redo: { branches: ['APP-51_3'], steps: [], current: 'APP-51_3' }, claude: 'available' }

/** What each action does to the stack when it goes well, and the steps it reports on its way. */
const ACTIONS = {
  'stack.restack': { phases: ['rebasing', 'rebased'], twist: 'restacked', result: { kind: 'done', moved: ['APP-51_3'] } },
  'stack.update': { phases: ['rebasing', 'rebased'], twist: 'restacked', result: { kind: 'done', moved: ['APP-51_1', 'APP-51_2', 'APP-51_3'] } },
  'stack.push': { phases: ['pushing', 'pushed'], twist: 'pushed', result: { pushed: ['APP-51_3'], failed: [] } },
  'pr.retarget': { phases: [], twist: null, result: { ok: true, id: 302, destination: 'APP-51_1' } },
  'stack.fix': { phases: [], twist: null, result: { ok: true, detail: 'APP-51_3 is now as it is on origin.' } }
} as const

async function act(name: keyof typeof ACTIONS): Promise<unknown> {
  const { phases, twist, result } = ACTIONS[name]
  const { answer } = stage
  stage.answer = null
  const step = (phase: ProgressEvent['phase']) => tell('stack.progress', { branch: 'APP-51_3', phase, from: '1f3a9c2', to: '8d07b4e' })
  const half = new Promise((resolve) => setTimeout(resolve, stage.wait[name] / 2))
  if (phases[0]) step(phases[0])
  await half
  if (answer) return answer
  if (name === 'stack.restack' && stage.twists.delete('conflict')) return CONFLICT
  if (name === 'pr.retarget') stage.twists.delete('wrong-target')
  if (name === 'stack.update') stage.twists.delete('base-moved')
  if (name === 'stack.fix') stage.twists.delete('merged-into')
  if (phases[1]) step(phases[1])
  if (twist) stage.twists.add(twist)
  await new Promise((resolve) => setTimeout(resolve, stage.wait[name] / 2))
  return result
}

/** APP-38 closed out: a workspace, and two merged branches in one repo. */
async function closeOut(name: Request, input: DeleteCopy): Promise<unknown> {
  const isForget = input.mode === 'forget'
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  if (name !== 'closeout.check') {
    await wait(stage.wait[name])
    const { answer } = stage
    stage.answer = null
    if (answer) return answer
    return name === 'closeout.delete' ? { ok: true, restore: input.side === 'local' ? `git branch ${input.branch} ${input.tip}` : `git push origin ${input.tip}:refs/heads/${input.branch}` } : { ok: true }
  }
  const steps = ['Find repos with APP-38', 'Fetch dashboard', 'Read PRs', "Find the stack's workspaces"].map((label, i) => ({ id: String(i), label }))
  for (const step of steps) {
    tell('closeout.progress', { ...step, state: 'running' })
    await wait(stage.wait[name] / steps.length)
  }
  const at = { id: 'w', path: '/work/APP-38', folder: '/work/APP-38', branch: 'APP-38_2', repo: 'dashboard', main: false, dirty: false }
  const pr = (id: number, state: string) => ({ id, state, host: 'GitHub' })
  const gone = { action: 'delete', tip: '1f3a9c2' }
  const declined = stage.twists.has('one-declined')
  const local = stage.twists.has('one-kept') ? { action: 'keep', reason: 'not-in-pr', commits: 2, tip: '8d07b4e' } : declined ? { action: 'opt-in', tip: '8d07b4e' } : gone
  const branches = [
    { repo: 'dashboard', branch: 'APP-38_1', pr: pr(71, 'MERGED'), local: gone, origin: isForget ? { action: 'skip' } : gone },
    { repo: 'dashboard', branch: 'APP-38_2', pr: pr(74, declined ? 'DECLINED' : 'MERGED'), local, origin: { action: isForget ? 'skip' : 'gone' } }
  ]
  const releases = [{ repo: 'dashboard', branch: 'APP-38_2', path: at.path, main: false, action: 'release', to: 'origin/develop' }]
  return { view: { kind: 'plan', key: 'APP-38', workspaces: isForget ? [] : [{ ...at, action: 'complete' }], releases, branches, ...(isForget && { mode: 'forget' }) }, steps: steps.map((step) => ({ ...step, state: 'done' })), cli: true }
}

const LONG = 'APP-51-move-checkout-to-the-new-tax-service'
/** The machine knows a renamed stack by its own name. */
const asked = (input: unknown) => JSON.parse(JSON.stringify(input ?? null).replaceAll(LONG, 'APP-51'))

const idOf = (words: string) => [...words].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0').slice(0, 7)

/** Made-up ids that act like git's: a branch's changes with the commit it sits on, and so do those above it. */
function addCommits(entries: { branch: string; parent: string; behind: number; commit?: string; sitsOn?: string }[]): void {
  const ids = new Map<string, string>()
  for (const [i, entry] of entries.entries()) {
    entry.sitsOn = entry.behind ? idOf(`${entry.parent} before`) : (ids.get(entry.parent) ?? idOf(entry.parent))
    ids.set(entry.branch, idOf(entry.branch + entry.sitsOn))
    entry.commit = `${ids.get(entry.branch)} ${['Read rates from the tax service', 'Show the tax on each line of the cart', 'Drop the old tax tables'][i % 3]}`
  }
}

// The answers are plain JSON from the showcase, so the twists are done to that.
function twisted(name: Request, answer: any): unknown {
  const { twists } = stage
  if (name === 'stack.get' && answer.kind === 'stack') {
    answer.ticketUrl = `https://acme.atlassian.net/browse/${answer.key}`
    const top = answer.entries.at(-1)
    if (twists.has('not-checked-out')) answer.current = null
    if (twists.has('on-the-lowest')) answer.current = answer.entries[0].branch
    if (twists.has('restacked')) Object.assign(top, { behind: 0, needsPush: !twists.has('pushed') })
    if (twists.has('middle-behind')) answer.entries.forEach((entry: { behind: number }, i: number) => (entry.behind = i === 1 ? 1 : 0))
    if (twists.has('shared')) answer.authors = { mine: 4, others: [{ name: 'Dana Reyes', commits: 2 }] }
    if (twists.has('base-moved')) answer.entries[0].behind = 1
    if (twists.has('merged-into')) Object.assign(answer.entries[1], { mergedInto: answer.entries[0].branch, needsPush: false, behind: 0 })
    if (twists.has('theirs')) answer.authors = { mine: 0, others: [{ name: 'Dana Reyes', commits: 6 }] }
    if (twists.has('fourteen-branches')) {
      const [bottom, next] = answer.entries
      const more = Array.from({ length: 13 }, (_, i) => ({ ...next, position: i + 2, branch: `${answer.key}_${i + 2}`, parent: `${answer.key}_${i + 1}` }))
      answer.entries = [bottom, ...more]
      answer.current = more.at(-1)!.branch
    }
    if (twists.has('bottom-landed')) {
      answer.entries.shift()
      Object.assign(answer.entries[0], { parent: answer.defaultBranch, parentReason: 'default' })
    }
    addCommits(answer.entries)
  }
  if (name === 'stacks.status' && twists.has('APP-57-merged') && answer.host === 'Bitbucket') Object.assign(answer, { merged: 2, open: 0, none: 0 })
  if (name === 'prs.get' && answer.kind === 'ok') {
    if (twists.has('signed-out')) return { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' }
    const titles = ['Read tax rates from the new service', 'Show the tax on each line of the cart and in the receipt email', 'Drop the old tax tables']
    Object.values<any>(answer.byBranch).forEach((pr, i) => {
      pr.title = titles[i % titles.length]
      if (twists.has('wrong-target') && i === 1) pr.destination = 'develop'
      if (twists.has('merged-into') && i === 1) pr.state = 'MERGED'
      if (twists.has('ci-passed') && pr.ci?.rollup === 'INPROGRESS') pr.ci.rollup = 'SUCCESSFUL'
      // GitHub points a landed branch's PR at the base.
      if (twists.has('bottom-landed') && i === 1) pr.destination = 'develop'
    })
  }
  if (twists.has('long-base')) answer = JSON.parse(JSON.stringify(answer).replaceAll('"develop"', '"release/2026-winter-holidays"'))
  return twists.has('long-names') ? JSON.parse(JSON.stringify(answer).replaceAll('APP-51', LONG)) : answer
}

declare global {
  interface Window {
    stage: typeof stage
  }
}
Object.assign(window, { orca, stage })
stage.setTheme(address.get('theme') === 'dark' ? 'dark' : 'light')
