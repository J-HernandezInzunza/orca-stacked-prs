// The accounts the panel reads with: Bitbucket's, as Bitbucket itself answers for it, and the Jira team that tickets link to.
// No DOM. A token only passes through on its way to the worker, which keeps it in Orca's secrets; nothing here holds on to it.
import { jiraTeam } from '../jira'
import type { BitbucketStatus } from '../protocol'
import type { Result } from './result'

export type Accounts = {
  /** What Bitbucket last answered; null until it has. */
  bitbucket: BitbucketStatus | null
  /** Why it couldn't be asked. */
  problem: string | null
  doing: 'checking' | 'connecting' | 'disconnecting' | null
  /** When that began. */
  since: number
  /** The saved Jira team, '' for none; null until it's read. */
  team: string | null
  /** Why the last one typed wasn't saved. */
  teamProblem: string | null
  result: Result | null
}

export type AccountsDeps = {
  readStatus(): Promise<BitbucketStatus>
  connect(account: { email: string; token: string }): Promise<{ ok: true } | { ok: false; message: string }>
  disconnect(): Promise<unknown>
  readTeam(): Promise<unknown>
  saveTeam(team: string): Promise<void>
  show(): void
}

/** How long connecting shows at least, so a quick answer isn't a blink. */
export const accountsPace = { leastMs: 400 }

export function createAccounts(deps: AccountsDeps) {
  let accounts: Accounts = { bitbucket: null, problem: null, doing: null, since: 0, team: null, teamProblem: null, result: null }
  let isChanged = false

  function change(changes: Partial<Accounts>): void {
    accounts = { ...accounts, ...changes }
    deps.show()
  }

  async function ask(): Promise<void> {
    try {
      change({ bitbucket: await deps.readStatus(), problem: null, doing: null })
    } catch (error) {
      change({ problem: message(error), doing: null })
    }
  }

  /** Does something with the account, then asks Bitbucket where it stands. Returns whether it went well. */
  async function act(doing: 'connecting' | 'disconnecting', title: string, work: () => Promise<string | null>): Promise<boolean> {
    change({ doing, since: Date.now(), result: null })
    const least = new Promise((done) => setTimeout(done, accountsPace.leastMs))
    const [problem] = await Promise.all([work().catch(message), least])
    if (problem) {
      change({ doing: null, result: { tone: 'danger', title, lines: [problem], choices: [] } })
      return false
    }
    isChanged = true
    await ask()
    return true
  }

  return {
    now: () => accounts,
    /** Asks Bitbucket, and reads the team the first time. */
    check(): void {
      if (accounts.doing) return
      change({ doing: 'checking', since: Date.now(), result: null, teamProblem: null })
      void ask()
      if (accounts.team === null) void deps.readTeam().then((team) => change({ team: typeof team === 'string' ? team : '' }))
    },
    /** The worker saves these only once Bitbucket takes them. */
    async connect(email: string, token: string): Promise<boolean> {
      if (accounts.doing || !email.trim() || !token.trim()) return false
      return act('connecting', "Couldn't connect Bitbucket", async () => {
        const answer = await deps.connect({ email: email.trim(), token: token.trim() })
        return answer.ok ? null : answer.message
      })
    },
    async disconnect(): Promise<void> {
      if (accounts.doing || !hasToken(accounts.bitbucket)) return
      await act('disconnecting', "Couldn't remove the token", async () => (await deps.disconnect(), null))
    },
    /** Takes the team's name, its site, or a link to any ticket on it. Returns whether it was saved. */
    async saveTeam(typed: string): Promise<boolean> {
      const team = jiraTeam(typed)
      if (team === null) {
        change({ teamProblem: 'Only Jira Cloud sites, like your-team.atlassian.net, can be linked.' })
        return false
      }
      try {
        await deps.saveTeam(team)
        isChanged ||= team !== accounts.team
        change({ team, teamProblem: null })
        return true
      } catch (error) {
        change({ teamProblem: message(error) })
        return false
      }
    },
    dismiss: () => change({ result: null }),
    /** Whether what the stacks show may be different now. Asking takes the answer back to no. */
    takeChange(): boolean {
      const was = isChanged
      isChanged = false
      return was
    }
  }
}

export const hasToken = (status: BitbucketStatus | null) => !!status && status.state !== 'signed-out' && status.state !== 'no-key-store'
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
