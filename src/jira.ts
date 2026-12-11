// The Jira Cloud team a stack's ticket links to, as the Atlassian page's field takes it. No Node imports:
// the panel reads it too.

const SUFFIX = '.atlassian.net'
/** A team is one DNS label: letters, digits and inner dashes. */
const TEAM = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/** `PROJ-123`. Stack keys that aren't issue keys (e.g. `stacked-prs`) get no link. */
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/

/**
 * The team part of `<team>.atlassian.net` from what was typed: the team, the whole site, or a pasted Jira
 * URL. '' for nothing (no links); null when it isn't a Jira Cloud site, so it's refused rather than guessed.
 */
export function jiraTeam(typed: string): string | null {
  const text = typed.trim().toLowerCase()
  if (!text) return ''
  const host = text.replace(/^https?:\/\//, '').split('/')[0]
  const team = host.endsWith(SUFFIX) ? host.slice(0, -SUFFIX.length) : host.includes('.') ? null : host
  return team !== null && TEAM.test(team) ? team : null
}

/** The key's ticket on the team's Jira Cloud site; null without a team, or for a key that isn't an issue key. */
export function ticketUrl(team: string | null, key: string): string | null {
  return team && ISSUE_KEY.test(key) ? `https://${team}${SUFFIX}/browse/${key}` : null
}
