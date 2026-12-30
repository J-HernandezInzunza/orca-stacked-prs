// Stands in for Orca when the web panel runs in a plain browser (`npm run web`, and its checks): it answers from the
// showcase's invented machine, as late or as badly as it's told. The address says how it starts, like
// ?stack=APP-51&theme=dark&wait=60,700,900, and `stage` in the page's console changes it from there.
import { showcase } from './showcase'

type Request = 'stack.get' | 'prs.get' | 'stack.fetch'
/** What happened to the stack since: it's done to the answers, so git and the PRs agree. */
type Twist = 'long-names' | 'fourteen-branches' | 'bottom-landed' | 'ci-passed' | 'signed-out'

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
  wait: { 'stack.get': git, 'prs.get': prs, 'stack.fetch': origin } as Record<Request, number>,
  /** The requests that fail, with what they say. */
  fail: Object.fromEntries((address.get('fail') ?? '').split(',').map((name) => [name, 'no network'])) as Partial<Record<Request, string>>,
  twists: new Set((address.get('twists') ?? '').split(',').filter(Boolean) as Twist[]),
  /** Links the page asked Orca to open. */
  opened: [] as string[],

  focus(stack: string | null): void {
    stage.stack = stack
    tell('workspace.changed', focused())
  },
  setTheme(theme: 'light' | 'dark'): void {
    const root = document.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(theme)
    for (const [name, value] of Object.entries(THEMES[theme])) root.style.setProperty(`--orca-${name}`, value)
    tell('theme', { theme })
  }
}

const listeners = new Map<string, Set<(payload: unknown) => void>>()
const tell = (event: string, payload: unknown) => listeners.get(event)?.forEach((listener) => listener(payload))
const focused = () => ({ context: { workspaceId: `workspace of ${stage.stack}`, branch: null, displayName: stage.stack, terminals: [] } })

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
      const answer = showcase(stage.stack).requests![name] as unknown
      const result = twisted(name, typeof answer === 'function' ? answer(asked(input)) : answer)
      const problem = stage.fail[name]
      await new Promise((resolve) => setTimeout(resolve, stage.wait[name]))
      if (problem) throw new Error(problem)
      return result
    }
  },
  shell: {
    async openExternal(url: string) {
      stage.opened.push(url)
      return { opened: true }
    }
  }
}

const LONG = 'APP-51-move-checkout-to-the-new-tax-service'
/** The machine knows a renamed stack by its own name. */
const asked = (input: unknown) => JSON.parse(JSON.stringify(input ?? null).replaceAll(LONG, 'APP-51'))

// The answers are plain JSON from the showcase, so the twists are done to that.
function twisted(name: Request, answer: any): unknown {
  const { twists } = stage
  if (name === 'stack.get' && answer.kind === 'stack') {
    answer.ticketUrl = `https://acme.atlassian.net/browse/${answer.key}`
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
  }
  if (name === 'prs.get' && answer.kind === 'ok') {
    if (twists.has('signed-out')) return { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' }
    const titles = ['Read tax rates from the new service', 'Show the tax on each line of the cart and in the receipt email', 'Drop the old tax tables']
    Object.values<any>(answer.byBranch).forEach((pr, i) => {
      pr.title = titles[i % titles.length]
      if (twists.has('ci-passed') && pr.ci?.rollup === 'INPROGRESS') pr.ci.rollup = 'SUCCESSFUL'
      // GitHub points a landed branch's PR at the base.
      if (twists.has('bottom-landed') && i === 1) pr.destination = 'develop'
    })
  }
  return twists.has('long-names') ? JSON.parse(JSON.stringify(answer).replaceAll('APP-51', LONG)) : answer
}

declare global {
  interface Window {
    stage: typeof stage
  }
}
Object.assign(window, { orca, stage })
stage.setTheme(address.get('theme') === 'dark' ? 'dark' : 'light')
