import { assert, test } from 'orca/testing'
import type { BitbucketStatus } from '../protocol'
import { accountsPace, createAccounts, type Accounts, type AccountsDeps } from './accounts'
import { accountsPageOf } from './accounts-page'
import { WAITING } from './page'

accountsPace.leastMs = 0
const NOW = Date.parse('2026-01-05T12:00:00Z')
const CONNECTED: BitbucketStatus = { state: 'connected', email: 'sam@example.com' }
const settled = () => new Promise((resolve) => setTimeout(resolve, 5))

function start(changes: Partial<AccountsDeps> = {}) {
  const calls: string[] = []
  const answers: AccountsDeps = {
    readStatus: async () => CONNECTED,
    connect: async () => ({ ok: true }),
    disconnect: async () => ({ ok: true }),
    readTeam: async () => 'acme',
    saveTeam: async () => {},
    show: () => {},
    ...changes
  }
  const accounts = createAccounts({
    ...answers,
    connect: (account) => (calls.push(`connect ${account.email}`), answers.connect(account)),
    disconnect: () => (calls.push('disconnect'), answers.disconnect()),
    saveTeam: (team) => (calls.push(`team ${team}`), answers.saveTeam(team))
  })
  return { accounts, calls }
}

const partOf = (changes: Partial<Accounts>) => {
  const { accounts } = start()
  return accountsPageOf({ ...accounts.now(), ...changes }, NOW).accounts!
}

test('opening asks Bitbucket where the account stands, and reads the team', async () => {
  const { accounts } = start()
  accounts.check()
  assert.equal(accounts.now().doing, 'checking')
  await settled()
  const { bitbucket, team, doing } = accounts.now()
  assert.deepEqual([bitbucket, team, doing], [CONNECTED, 'acme', null])
})

test('a token never ends up in what the page knows', async () => {
  const { accounts } = start({ connect: async () => ({ ok: false, message: 'Bitbucket answered 401.' }) })
  const isTaken = await accounts.connect(' sam@example.com ', 'a-made-up-token')
  assert.equal(isTaken, false)
  assert.ok(!JSON.stringify(accounts.now()).includes('a-made-up-token'))
  assert.deepEqual(accounts.now().result?.lines, ['Bitbucket answered 401.'])
  assert.equal(accounts.takeChange(), false, 'nothing to read again')
})

test('connecting asks again who is connected, and the stacks are read again once', async () => {
  const { accounts, calls } = start()
  assert.equal(await accounts.connect('', 'token'), false)
  assert.equal(await accounts.connect('sam@example.com', 'a-made-up-token'), true)
  assert.deepEqual(calls, ['connect sam@example.com'])
  assert.deepEqual(accounts.now().bitbucket, CONNECTED)
  assert.deepEqual([accounts.takeChange(), accounts.takeChange()], [true, false])
})

test("there's nothing to disconnect until something is saved", async () => {
  let status: BitbucketStatus = { state: 'signed-out' }
  const { accounts, calls } = start({ readStatus: async () => status })
  accounts.check()
  await settled()
  await accounts.disconnect()
  assert.deepEqual(calls, [])
  status = CONNECTED
  accounts.check()
  await settled()
  await accounts.disconnect()
  assert.deepEqual(calls, ['disconnect'])
})

test('a team is taken from a link, and anything but Jira Cloud is refused', async () => {
  const { accounts, calls } = start()
  assert.equal(await accounts.saveTeam('https://acme.atlassian.net/browse/PROJ-1'), true)
  assert.equal(await accounts.saveTeam('jira.example.com'), false)
  assert.deepEqual(calls, ['team acme'])
  assert.equal(accounts.now().team, 'acme')
  assert.match(accounts.now().teamProblem!, /Only Jira Cloud/)
})

test('each answer of Bitbucket has its words, and places are kept until there is one', () => {
  assert.equal(partOf({}).name, WAITING)
  const words = (bitbucket: BitbucketStatus) => partOf({ bitbucket }).name
  assert.equal(words(CONNECTED), 'Connected')
  assert.equal(words({ state: 'rejected', email: 'sam@example.com', message: '' }), 'Token rejected')
  assert.equal(words({ state: 'signed-out' }), 'Not connected')
  assert.deepEqual([partOf({ bitbucket: CONNECTED }).hasToken, partOf({ bitbucket: { state: 'signed-out' } }).hasToken], [true, false])
  assert.equal(partOf({ bitbucket: { state: 'no-key-store' } }).isLocked, true)
})

test("when Bitbucket can't be asked, the last answer stays and the status says why", () => {
  const { accounts } = start()
  const page = accountsPageOf({ ...accounts.now(), bitbucket: CONNECTED, problem: 'no network' }, NOW)
  assert.equal(page.accounts!.name, 'Connected')
  assert.deepEqual([page.status.tone, page.status.reason], ['warning', 'no network'])
})
