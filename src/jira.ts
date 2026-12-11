// Where a stack's ticket lives in Jira, from the same toolkit setup pr-and-notify uses. Separate from
// the PR host: a repo on any host can have a Jira key.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Where pr-and-notify finds the toolkit: `$ATLASSIAN_BIN_DIR`, else the installed skill. */
export function toolkitDir(env: Record<string, string | undefined>, home: string): string {
  return env.ATLASSIAN_BIN_DIR || join(home, '.claude', 'skills', 'atlassian-toolkit', 'bin')
}

/** `PROJ-123`. Stack keys that aren't issue keys (e.g. `stacked-prs`) get no link. */
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/

/** The toolkit's Jira site: `$ATLASSIAN_SITE`, else its config's `account.site`; null without either. */
export async function jiraSite(env: Record<string, string | undefined>, toolkitDir: string | null): Promise<string | null> {
  if (env.ATLASSIAN_SITE) return env.ATLASSIAN_SITE
  const config = toolkitDir ? join(toolkitDir, '_config.mjs') : null
  if (!config || !existsSync(config)) return null
  try {
    const { loadConfig } = await import(pathToFileURL(config).href)
    return loadConfig('atlassian-toolkit')?.account?.site || null
  } catch {
    // Unreadable or too-open config: no link, rather than a failed stack read.
    return null
  }
}

export function ticketUrl(site: string | null, key: string): string | null {
  return site && ISSUE_KEY.test(key) ? `https://${site}/browse/${key}` : null
}
