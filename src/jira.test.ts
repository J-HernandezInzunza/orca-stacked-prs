// The Jira Cloud team a stack's ticket links to: what the Atlassian page's field takes, and the link.
import { assert, test } from 'orca/testing'
import { jiraTeam, ticketUrl } from './jira'

test('the field takes the team part, a whole site, or a pasted Jira URL, and keeps only the team', () => {
  for (const typed of ['acme', ' Acme ', 'acme.atlassian.net', 'https://acme.atlassian.net/', 'https://acme.atlassian.net/browse/PROJ-1', 'acme-eu']) {
    assert.equal(jiraTeam(typed), typed.trim().toLowerCase().includes('acme-eu') ? 'acme-eu' : 'acme', typed)
  }
  assert.equal(jiraTeam(''), '', 'empty clears it: no links')
  assert.equal(jiraTeam('   '), '')
})

test("anything that isn't a Jira Cloud team is refused rather than guessed", () => {
  for (const typed of ['jira.acme.com', 'https://jira.acme.com', 'ac me', 'acme_corp', '-acme', 'acme.atlassian.com']) {
    assert.equal(jiraTeam(typed), null, typed)
  }
})

test("an issue key links to its ticket on the team's site; any other key, or no team, gets none", () => {
  assert.equal(ticketUrl('acme', 'PROJ-1'), 'https://acme.atlassian.net/browse/PROJ-1')
  assert.equal(ticketUrl('acme', 'stacked-prs'), null)
  assert.equal(ticketUrl('', 'PROJ-1'), null)
  assert.equal(ticketUrl(null, 'PROJ-1'), null)
})
