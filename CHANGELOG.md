# Changelog

## Unreleased

- Restack and Update work on a stack that isn't checked out anywhere, and on one that's open in several workspaces.
- They rebase in a temporary folder. Your branches move together once it all went well, and then the workspaces open on them get the new files. A conflict moves nothing, and a crash never leaves some moved and others not.
- Uncommitted changes stop a Restack or an Update only in a workspace whose branch has to move.
- With no workspace on the stack, Claude Code resolves a conflict in a folder of its own, and the stack says when something was left halfway there.
- Restack no longer leaves out a commit that has the same author, second and message as one on the branch below, as a script or an agent can make them.

## 0.4.0

- A new icon, with a lighter case that stands out on dark backgrounds.
- The Atlassian page's token field is labelled **Bitbucket API token**, since that is the token it takes.
- A merged branch's badge names the repo's own default branch (**in main**), instead of always saying **in develop**.
- The listing says **update from base**, since the button names the repo's own base.
- A repo whose default branch has another name, such as `trunk`, now has a base: when origin has no `develop`, `main` or `master`, it's origin's default branch.
- `git config stacked-prs.base <branch>` names a repo's base when that pick is wrong.
- Close out and Forget refuse in a repo with no base branch, since whose the stack is can't be told there.
- Close out and Forget check again whose the stack is before they mark, move or remove each workspace, as they already did before deleting a branch.

## 0.3.0

- A bottom PR squash-merged from several commits now reads as merged, so Update from develop lands the branches above it on develop with only their own commits, instead of asking you to rebase by hand.
- Push after landing a stack on develop past a merged branch no longer holds the branches above it for "commits origin has": those were the merged branch's own, already in develop as a squash.

## 0.2.1

- The listing's description no longer spells out the branch naming.

## 0.2.0

- Claude Code on a conflict is now your choice: **Resolve rebase conflicts with Claude Code** in Settings asks each time by default (one press on the conflict's **Resolve with Claude Code**), or starts automatically, or never. Before, it started on every conflict.
- Claude Code is offered only when it's installed, found on `PATH`, where its installer puts it, under nvm, volta, asdf or bun, or through your login shell; the terminal runs the one that was found. Without it, the conflict says how to get it.
- A listing image of Claude Code resolving a conflict.
- CONTRIBUTING.md and SECURITY.md, a bug report form, and badges.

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
