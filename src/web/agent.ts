// Claude Code resolving a conflict: starting it is the runner's, following it is done here. Orca says how it's doing, and git
// whether its branches landed. It's kept until it's closed or put away, under the workspace it was started from, where
// today's panel keeps it too. No DOM.
import { parseStackBranch } from '../names'
import type { StackView } from '../protocol'
import type { HandedOver } from '../restack'
import type { Stack } from './loader'
import { GIVE_UP, GIVING_UP, type Choice, type Result, type Step } from './result'

/** What Orca calls the state of an agent. `done` is only about its turn: git says whether the stack is. */
export type OrcaState = 'working' | 'blocked' | 'waiting' | 'done'
export type Agent = HandedOver & {
  /** `restacked`: git says it landed, but Claude Code hasn't said it's done. `closed`: it landed and its terminal is gone. */
  state: 'working' | 'waiting' | 'stopped' | 'restacked' | 'finished' | 'closed'
  /** What a check someone asked for found still undone. */
  note?: string
  /** It stopped because its terminal was closed. */
  isGone?: boolean
  repo?: string
}
export type Agents = Record<string, Agent>
type Target = { key: string; repo?: string }

export type AgentDeps = {
  recall(): Promise<Agents | undefined>
  remember(agents: Agents): unknown
  readStack(target: Target): Promise<StackView>
  isClean(target: { key: string; repo: string }): Promise<boolean>
  /** Whether its terminal is still there, and Orca's state for it if it has one. */
  ask(target: { key: string; repo?: string; terminalId: string; workspaceId?: string }): Promise<{ alive: boolean; state?: OrcaState }>
  showTerminal(terminalId: string): Promise<unknown>
  closeTerminal(target: { terminalId: string; key?: string; repo?: string }): Promise<unknown>
  /** Undoes what it left halfway in its own folder. */
  giveUp(target: { key: string; repo?: string }): Promise<{ message: string | null }>
  /** It got further, so its stack may have changed too. */
  changed(): void
  show(): void
}

type Seen = { isAlive: boolean; orca?: OrcaState; notYet: string[]; isClean: boolean }

export function createFollower(deps: AgentDeps) {
  let agents: Agents = {}
  /** Those put away while at work, by their state then: news brings them back. */
  const putAway = new Map<string, Agent['state']>()
  /** Counts each one's checks, so an answer that a newer check overtook is dropped. */
  const latest = new Map<string, number>()
  const checking = new Set<string>()
  const isRead = deps.recall().then((kept) => {
    agents = { ...kept, ...agents }
    deps.show()
  }, () => {})

  const placeOf = (terminalId: string) => Object.keys(agents).find((place) => agents[place].terminalId === terminalId)
  const on = ({ key, repo }: Pick<Stack, 'key' | 'repo'>) =>
    Object.values(agents).find((agent) => keyOf(agent) === key && (agent.repo ?? repo) === repo) ?? null

  function put(place: string, next: Agent | null): void {
    const { [place]: before, ...others } = agents
    if (JSON.stringify(before) === JSON.stringify(next ?? undefined)) return
    agents = next ? { ...others, [place]: next } : others
    deps.show()
    void deps.remember(agents)
    if (before && next && before.state !== next.state) deps.changed()
  }

  /** Orca's word comes from an event, or else is asked for. */
  async function check(agent: Agent, { orca, isAsked = false }: { orca?: OrcaState; isAsked?: boolean } = {}): Promise<void> {
    const key = keyOf(agent)
    if (!key) return
    if (isAsked) putAway.delete(agent.terminalId)
    const { terminalId, workspaceId, repo } = agent
    const mine = (latest.get(terminalId) ?? 0) + 1
    latest.set(terminalId, mine)
    // Orca first: once it says it's done, git read after that has all of it. The other way round, it could look unfinished.
    const asked = orca ? { alive: true, state: orca } : await deps.ask({ key, repo, terminalId, workspaceId })
    const stack = await deps.readStack({ key, repo })
    const notYet = stack.kind === 'stack' ? notOnParent(stack, agent.branches) : agent.branches
    const isClean = stack.kind === 'stack' && !notYet.length && (await deps.isClean({ key, repo: stack.repo }))
    const place = placeOf(terminalId)
    if (place === undefined || mine !== latest.get(terminalId)) return
    const seen = { isAlive: asked.alive, orca: asked.state, notYet, isClean }
    const next = nextOf(agents[place], seen)
    put(place, next && isAsked && next.state === 'working' ? { ...next, note: whyNotYet(seen) } : next)
  }

  /** What can't be read now is looked at again later, and the page says itself when git or Orca can't be reached. */
  async function tryCheck(...args: Parameters<typeof check>): Promise<void> {
    const [{ terminalId }] = args
    checking.add(terminalId)
    await check(...args).catch(() => {})
    checking.delete(terminalId)
  }

  return {
    /** The one at work on a stack, or done with it. */
    on,
    /** What it has to say, unless that was put away. */
    resultOn(stack: Stack): Result | null {
      const agent = on(stack)
      return agent && putAway.get(agent.terminalId) !== agent.state ? resultOf(agent) : null
    },
    /** Claude Code was started on a stack's conflict. One that was there before is forgotten. */
    follow(workspace: string | null, { key, repo }: Stack, handedOver: HandedOver): void {
      const last = on({ key, repo })
      if (last) put(placeOf(last.terminalId)!, null)
      put(String(workspace), { ...handedOver, state: 'working', repo })
    },
    /** Looks how it's doing: when its stack was read again, and now and then while it works. */
    async look(stack: Stack, isAsked = false): Promise<void> {
      await isRead
      const agent = on(stack)
      // One nobody asked for doesn't take over from one on its way.
      if (agent && agent.state !== 'closed' && (isAsked || !checking.has(agent.terminalId))) await tryCheck(agent, { isAsked })
    },
    /** News from Orca, about any agent in any workspace. */
    onStatus({ terminalId, state }: { terminalId?: string; state: OrcaState }): void {
      const place = terminalId && placeOf(terminalId)
      if (!place) return
      if (state === 'waiting' || state === 'blocked') put(place, { ...agents[place], state: 'waiting', note: undefined })
      else void tryCheck(agents[place], { orca: state })
    },
    /** Says again what was put away. */
    tell(agent: Agent): void {
      putAway.delete(agent.terminalId)
      deps.show()
    },
    async choose(agent: Agent, step: Step): Promise<void> {
      const forget = () => {
        const place = placeOf(agent.terminalId)
        if (place !== undefined) put(place, null)
      }
      if (step.does === 'show-terminal') await deps.showTerminal(agent.terminalId)
      else if (step.does === 'check-agent') await tryCheck(agent, { isAsked: true })
      else if (step.does === 'close-agent') await deps.closeTerminal({ terminalId: agent.terminalId, key: keyOf(agent), repo: agent.repo }).then(forget)
      else if (step.does === 'give-up') {
        const { message } = await deps.giveUp({ key: keyOf(agent)!, repo: agent.repo })
        const place = placeOf(agent.terminalId)
        if (message === null) forget()
        else if (place !== undefined) put(place, { ...agents[place], note: message })
        deps.changed()
      } else if (step.does === 'dismiss' && isAtWork(agent)) {
        putAway.set(agent.terminalId, agent.state)
        deps.show()
      } else if (step.does === 'dismiss') forget()
    }
  }
}

const isAtWork = ({ state }: Agent) => state === 'working' || state === 'waiting'

/** Why nothing else can run in the stack meanwhile; null once its branches landed. */
export function whyWait(agent: Agent | null): string | null {
  if (!agent) return null
  if (isAtWork(agent)) return 'Claude Code is resolving a conflict.'
  return agent.state === 'stopped' ? 'Claude Code stopped halfway. Its message says how to go on.' : null
}

/** The branches it's still working on, as a step of the stack's, so their rows say so. */
export function resolving(agent: Agent | null) {
  if (!agent || !isAtWork(agent)) return {}
  return Object.fromEntries(agent.branches.map((branch) => [branch, { branch, phase: 'resolving' as const }]))
}

const keyOf = (agent: Agent) => parseStackBranch(agent.branches[0] ?? '')?.key

/** Where it stands, from what Orca and git say. Null when it finished and its terminal was closed: nothing is left to say. */
function nextOf(agent: Agent, { isAlive, orca, notYet, isClean }: Seen): Agent | null {
  const to = (state: Agent['state']): Agent => (state === agent.state ? agent : { ...agent, state, note: undefined })
  const hasLanded = !notYet.length
  // Once it's finished, a commit of yours below it doesn't unfinish it.
  if (agent.state === 'finished' && !isAlive) return null
  if (agent.state === 'finished' && orca !== 'working') return agent
  if (!isAlive) return hasLanded ? to('closed') : { ...to('stopped'), isGone: true }
  if (orca === 'done' || (agent.state === 'stopped' && !orca)) return to(hasLanded ? 'finished' : 'stopped')
  if (orca === 'waiting' || orca === 'blocked') return to('waiting')
  if (hasLanded && isClean) return to('restacked')
  // An older Orca can't say: it's still waiting for an answer, as far as anyone knows.
  return to(agent.state === 'waiting' && !orca ? 'waiting' : 'working')
}

function notOnParent({ entries }: Stack, branches: string[]): string[] {
  return branches.filter((branch) => {
    const entry = entries.find((each) => each.branch === branch)
    return !entry || (entry.behind ?? 0) > 0 || entry.parentReason === 'missing'
  })
}

const whyNotYet = ({ notYet }: Seen) => (notYet.length ? `Not there yet: ${notYet.join(', ')}.` : 'Its changes are not all committed yet.')

const SHOW: Choice = { does: 'show-terminal', label: 'Go to its terminal' }
const CHECK: Choice = { does: 'check-agent', label: 'Check now' }
const CLOSE: Choice = { does: 'close-agent', label: 'Close Claude Code' }
const LANDED = 'Every branch sits on the one below again.'

const SAYS: Record<Agent['state'], (branches: string, agent: Agent) => Result> = {
  working: (branches, { note = "It won't push. That stays with you." }) => ({
    tone: 'accent',
    title: 'Claude Code is on the conflict',
    lines: [`It's redoing the rebase for ${branches}.`, note],
    choices: [SHOW, CHECK]
  }),
  waiting: (branches) => ({ tone: 'warning', title: 'Claude Code needs you', lines: [`It stopped to ask about ${branches}.`, 'Answer it in its terminal.'], choices: [SHOW] }),
  stopped: (branches, { isGone, folder, note }) => isGone && folder ? { tone: 'warning', title: 'Claude Code stopped halfway', lines: [`Still not on the one below: ${branches}. Its terminal is closed.`, note ?? GIVING_UP], choices: [GIVE_UP, CHECK] } : ({
    tone: 'warning',
    title: 'Claude Code stopped halfway',
    lines: [
      `Still not on the one below: ${branches}.`,
      isGone ? 'Its terminal is closed. If git is still in the middle of a rebase, git rebase --abort ends it. Then put this away and try again.' : 'Look in its terminal, or put this away to try again.'
    ],
    choices: isGone ? [CHECK] : [SHOW, CHECK, CLOSE]
  }),
  restacked: () => ({ tone: 'success', title: 'The stack looks restacked', lines: [LANDED, "Claude Code hasn't said it's done, so look in its terminal before you push."], choices: [SHOW, CLOSE] }),
  finished: () => ({ tone: 'success', title: 'Claude Code resolved it', lines: ['Check the stack, then push.', 'Its session is still open, to look over what it did.'], choices: [CLOSE, SHOW] }),
  closed: () => ({ tone: 'success', title: "Claude Code's terminal is closed", lines: [LANDED, 'Check the stack, then push.'], choices: [] })
}

/** The same agent says the same thing, so what's on screen stays put. */
const said = new WeakMap<Agent, Result>()
function resultOf(agent: Agent): Result {
  if (!said.has(agent)) said.set(agent, SAYS[agent.state](agent.branches.join(', '), agent))
  return said.get(agent)!
}
