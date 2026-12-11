# Changelog

## 0.1.0

First release.

- Every stack on this machine in the right sidebar, grouped by whose it is, with each stack's PRs counted from its host.
- A stack's branches on their parents, with commits ahead and behind, push state, each PR and its CI.
- Restack, Update from develop and Push with a lease; fixes for a PR merged into its parent; Claude Code to resolve a rebase conflict.
- Stacks across several repos, with a tab per repo.
- Close out a merged stack, and Forget one that isn't yours.
- PRs and CI from GitHub through `gh`, and from Bitbucket Cloud through its API with a token connected in the panel.
- Opt-in: mark and remove workspaces through Orca's CLI during Close out.
