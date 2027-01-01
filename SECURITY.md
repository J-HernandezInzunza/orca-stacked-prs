# Security

Stacked PRs runs as a trusted worker: plain Node on your machine with your user's access, as Orca shows
when you install it. It handles your repos' branches and, on Bitbucket, an API token.

## What Stacked PRs does and doesn't do

- **Git, in Orca's repos.** It runs `git` in the folders of your Orca projects and workspaces. Refresh and a
  workspace's first look fetch from origin, which changes no branch. Restack, Update, Push, the fixes and
  Close out change branches only when you press them, and Push and Close out's deletes use a lease on the
  tip you saw. Restack and Update rebase in a temporary folder inside the repo's `.claude/worktrees`, and remove it.
- **A terminal only for Claude Code, when you let it.** When a Restack or Update hits a conflict and
  Claude Code is installed, it opens a terminal in the workspace the stack is open in, or in a folder of
  its own when there's none. It starts Claude Code there with a prompt to resolve it, which tells it never
  to push or force anything. By default it asks first, one press per conflict; the setting can make it
  start automatically, or never.
- **Your Bitbucket token stays in Orca's encrypted secrets.** It's checked with Bitbucket before it's
  saved, sent only to `api.bitbucket.org`, and never comes back to the panel, not even in part.
- **GitHub through your `gh`.** It never sees a GitHub token; `gh` uses its own sign-in.
- **The `orca` CLI only when you turn it on.** Marking and removing workspaces goes through the CLI only
  with the experimental setting on, and only for the stack you're closing out.
- **No telemetry.** No network calls beyond Bitbucket's API and what `gh` and `git` do for you.

A report that any of these doesn't hold is a security issue.

## Supported versions

Only the latest release gets fixes. Stacked PRs is in early development.

## Reporting a vulnerability

Don't open a public issue. Report it privately through GitHub:
[Security → Report a vulnerability](https://github.com/J-HernandezInzunza/orca-stacked-prs/security/advisories/new).

Include what you found, how to reproduce it, and what it exposes. Use a throwaway repo and token, not real
ones. You'll get a reply within a week.
