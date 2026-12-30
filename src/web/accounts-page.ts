// What the Bitbucket and Jira page shows. No DOM. Its form is always there, whatever Bitbucket answers, so nothing makes way
// for it: with a token saved, typing another one replaces it.
import type { RowMark } from '../closeout-view'
import type { BitbucketStatus } from '../protocol'
import { hasToken, type Accounts } from './accounts'
import { NOTICED_MS, WAITING, type Page, type Slot, type Status } from './page'

export type AccountsPart = {
  mark: RowMark
  name: Slot<string>
  detail: Slot<string>
  /** The saved email, for a field that nothing was typed in. */
  email: string
  hasToken: boolean
  /** No email or token can be taken now. */
  isLocked: boolean
  isConnecting: boolean
  isDisconnecting: boolean
  team: string
  /** Under the team: what it does, or why it wasn't saved. */
  teamNote: string
  isTeamRefused: boolean
}

export function accountsPageOf(accounts: Accounts, now: number): Page {
  const { bitbucket, doing, team, teamProblem, result } = accounts
  return {
    place: 'accounts',
    title: 'Atlassian',
    ticketUrl: null,
    subtitle: 'Bitbucket and Jira',
    status: statusOf(accounts, now),
    isBusy: doing !== null,
    body: [],
    items: null,
    buttons: [{ action: 'back', text: 'Back', isRunning: false, blocked: null }],
    result,
    accounts: {
      ...(bitbucket ? standing(bitbucket) : { mark: 'waiting', name: accounts.problem ? 'Not checked' : WAITING, detail: accounts.problem ? null : WAITING }),
      email: bitbucket && 'email' in bitbucket ? bitbucket.email : '',
      hasToken: hasToken(bitbucket),
      isLocked: doing === 'connecting' || doing === 'disconnecting' || bitbucket?.state === 'no-key-store',
      isConnecting: doing === 'connecting',
      isDisconnecting: doing === 'disconnecting',
      team: team ?? '',
      teamNote: teamProblem ?? (team ? `PROJ-123 links to ${team}.atlassian.net/browse/PROJ-123.` : 'With a team, a stack named after a ticket links to it.'),
      isTeamRefused: teamProblem !== null
    }
  }
}

function standing(status: BitbucketStatus): Pick<AccountsPart, 'mark' | 'name' | 'detail'> {
  switch (status.state) {
    case 'connected':
      return { mark: 'done', name: 'Connected', detail: `As ${status.email}` }
    case 'rejected':
      return { mark: 'failed', name: 'Token rejected', detail: 'Bitbucket no longer takes the saved token. Connect again with a new one.' }
    case 'unchecked':
      return { mark: 'kept', name: 'Token not checked', detail: status.message }
    case 'signed-out':
      return { mark: 'waiting', name: 'Not connected', detail: "PRs and CI on bitbucket.org can't be read yet." }
    case 'no-key-store':
      return { mark: 'kept', name: "Can't connect here", detail: 'Orca has no key store on this system to keep a token in.' }
  }
}

function statusOf({ doing, since, problem }: Accounts, now: number): Status {
  if (doing === 'connecting') return { tone: 'neutral', text: 'Checking the token with Bitbucket…', reason: null }
  if (doing === 'disconnecting') return { tone: 'neutral', text: 'Removing the saved token…', reason: null }
  if (doing) return { tone: 'neutral', text: now - since < NOTICED_MS ? '' : 'Asking Bitbucket…', reason: null }
  if (problem) return { tone: 'warning', text: "Couldn't ask Bitbucket.", reason: problem }
  return { tone: 'neutral', text: '', reason: null }
}
