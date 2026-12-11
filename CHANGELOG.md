# Changelog

## Unreleased

- Claude Code on a conflict is now your choice: **Resolve rebase conflicts with Claude Code** in Settings asks each time by default (one press on the conflict), or starts automatically, or never. It's offered only when Claude Code is installed, and the terminal runs the `claude` that was found.

## 0.1.0

First release.

- Every stack on this machine in the right sidebar, grouped by whose it is, with each stack's PRs counted from its host.
- A stack's branches on their parents, with commits ahead and behind, push state, each PR and its CI.
- Restack, Update from develop and Push with a lease; fixes for a PR merged into its parent; Claude Code to resolve a rebase conflict.
- Stacks across several repos, with a tab per repo.
- Close out a merged stack, and Forget one that isn't yours.
- PRs and CI from GitHub through `gh`, and from Bitbucket Cloud through its API.
- An Atlassian page (the plug icon on the list) to connect Bitbucket with an API token, checked with Bitbucket before it's saved in Orca's encrypted secrets and never shown again, and to set the Jira Cloud team a stack's ticket links to.
- Stacks whose PRs can't be read say why on their pills, and a missing Bitbucket connection is called out above the list and at the top of the stack.
- Opt-in: mark and remove workspaces through Orca's CLI during Close out.
