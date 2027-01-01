# <img src="assets/icon.png" alt="" width="36" height="36" align="top"> Stacked PRs

Fix one branch and the rest of the stack follows. Every stacked PR and its CI, in [Orca](https://orca.dev)'s sidebar.

[![CI](https://github.com/J-HernandezInzunza/orca-stacked-prs/actions/workflows/ci.yml/badge.svg)](https://github.com/J-HernandezInzunza/orca-stacked-prs/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/tag/J-HernandezInzunza/orca-stacked-prs?label=release)](https://github.com/J-HernandezInzunza/orca-stacked-prs/tags)
[![Orca 1.4.259+](https://img.shields.io/badge/orca-%3E%3D1.4.259-blue)](https://orca.dev)
[![License: MIT](https://img.shields.io/github/license/J-HernandezInzunza/orca-stacked-prs)](LICENSE)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%99%A5-ea4aaa)](https://github.com/sponsors/J-HernandezInzunza)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-dark.png">
  <img alt="The list of stacks grouped by whose they are, beside a three-branch stack with open PRs, CI passed, running and failed, and one branch behind." src="assets/screenshot-light.png">
</picture>

Small PRs get better reviews, until a fix in the first one means rebasing and force-pushing every
branch above it. Stacked PRs does that part for you, on GitHub and Bitbucket.

- **See the whole stack.** Each branch on its parent, commits ahead and behind, its PR and its CI.
- **Restack in one click.** A fix on any branch reaches the ones above it. If anything conflicts, no branch moves.
- **Hand conflicts to Claude Code.** It redoes the rebase in a terminal and resolves it; you check the result and push.
- **Close out when it's merged.** Free the workspaces and delete the merged branches, here and on origin, in one pass.

## Try it

```sh
orca plugin install J-HernandezInzunza/orca-stacked-prs
```

Or open [its page on orca.dev](https://orca.dev/plugins/J-HernandezInzunza/orca-stacked-prs) and choose
**Open in Orca**. Then open **Stacked PRs** in the right sidebar.

Name your branches `<KEY>_<n>`: `PROJ-12_1`, `PROJ-12_2`, or `fix-tax_1`. That's the whole convention.
PRs and CI need `gh` logged in, or a Bitbucket token; everything else works without them.

It's early, so expect rough edges. [Issues](https://github.com/J-HernandezInzunza/orca-stacked-prs/issues) are welcome.

## A closer look

### Restack, update, push

| Press | When | What moves |
|---|---|---|
| **Restack** | You fixed a branch and want to ship just that | Only the branches above it, so the other PRs stay quiet |
| **Update from base** | You also want the latest from the base branch, or the bottom PR merged | The whole stack; merged branches drop out |
| **Push** | You've looked it over | Every branch that differs from origin, each with a lease |

The base is the branch your stacks land on: `develop`, `main`, `master` or your repo's own default. The
button names it, so on `main` it reads **Update from main**. If it picks the wrong one, [set it](#more) under
**Choose the base branch**.

### Conflicts, resolved

With [Claude Code](https://claude.com/claude-code) installed, a conflict offers **Resolve with Claude Code**.
It works in a terminal you can watch, and is told never to push or force anything. Have it ask each time
(the default), start automatically, or never.

<img alt="A stack whose restack conflicted, with Claude Code resolving it, beside the same stack once it's done: the branch on its parent, waiting for a push." src="assets/screenshot-claude.png">

### One ticket, several repos

A ticket split across repos is still one stack: one card in the list, a tab per repo, and one Close out.

<img alt="A stack split across two repos with a tab per repo, beside a Bitbucket stack that says Bitbucket isn't connected, with Connect." src="assets/screenshot-repos.png">

### Close out

Once every PR is merged or declined, **Close out stack…** checks origin again and shows what it will
delete, what it will keep and why, before anything changes. Then it moves your workspaces off the
branches, deletes the merged ones, and gives you a command to restore each.

### Bitbucket and Jira

Connect Bitbucket once, and set your Jira team to link each stack to its ticket.

<img alt="The Atlassian page before connecting, with email, API token and Jira team fields, beside it after: connected, a token saved." src="assets/screenshot-atlassian.png">

## Safe by default

- **All or nothing.** The rebase happens in a temporary folder. Your branches move together once it all went well, so a conflict moves nothing, and a crash never leaves some moved and others not.
- **Your unsaved work stays yours.** Restack and Update stop first when a branch that has to move has uncommitted changes.
- **Restack and Update never push.** Push uses a lease on each branch, and stops if origin has commits you don't, unless you choose to overwrite them.
- **Unmerged work is kept.** Close out keeps a branch with commits that haven't landed, unless you choose **Delete anyway**.
- **Colleagues' stacks are protected.** Push asks first, and Close out isn't offered.
- **Your token stays put.** It's kept in Orca's encrypted secrets, sent only to Bitbucket, and never shown again. No telemetry.

It runs as a trusted worker, with your user's access. [SECURITY.md](SECURITY.md) says exactly what it
does with that, and how to report a vulnerability.

## More

<details>
<summary>Install from Orca's settings</summary>

1. In **Settings → Plugins**, choose **Add marketplace**, with URL
   `https://github.com/stablyai/orca-community-plugins.git` and ref `main`. You only do this once.
2. Search for **Stacked PRs** and choose **Install**.

</details>

<details>
<summary>Connect GitHub, Bitbucket and Jira</summary>

The host comes from each repo's origin. Without a connection you still get the stack, Restack, Update and Push.

- **GitHub:** install [`gh`](https://cli.github.com) and run `gh auth login`.
- **Bitbucket Cloud:** open the **Atlassian** page (the plug icon on the list, or **Connect** on a stack) and
  enter your Atlassian email and an API token. The token is checked with Bitbucket before it's saved, and
  needs these scopes:

  ```
  read:account
  read:user:bitbucket
  read:repository:bitbucket
  read:pullrequest:bitbucket
  write:pullrequest:bitbucket
  ```

- **Jira Cloud:** on the same page, enter the part of your team's address before `.atlassian.net`. A stack
  whose key is an issue key (`PROJ-123`) then links to its ticket.

</details>

<details>
<summary>Settings</summary>

In **Settings → Stacked PRs**:

- **Your other git emails:** emails you've also committed under, one per line, so your stacks are told from
  colleagues'.
- **Resolve rebase conflicts with Claude Code:** Ask each time (default), Automatically or Never.
- **Mark and remove workspaces through Orca's CLI (experimental):** off by default. Orca's plugin API can't
  mark a workspace Completed or remove it yet, so with this on, Close out runs the `orca` CLI to do both, and
  Forget to remove them. It goes around the plugin API and can break after an Orca update; turning it on is
  your consent to that. Off, both still move workspaces off their branches and delete the branches.

</details>

<details>
<summary>Choose the base branch</summary>

The base is the first of these that origin has:

1. `develop`
2. `main`
3. `master`
4. origin's default branch, such as `trunk`, as your clone recorded it (`git remote set-head origin --auto`
   refreshes it)

If that's the wrong one, such as a `develop` nobody uses any more, name it in the repo:

```sh
git config stacked-prs.base main
```

It applies to that clone and all its worktrees, and isn't shared with your team. If origin doesn't have the
branch you name, or it's named like a stack branch (`release_2`), the plugin finds no base: nothing is
rebased, pushed, closed out or forgotten until you fix it.
`git config --unset stacked-prs.base` goes back to the automatic pick.

</details>

<details>
<summary>How a stack is read</summary>

- `_1` targets the default branch, the stack's base, and `_n` targets `_<n-1>`.
- When a parent has merged, the next branch falls through to the default branch, even if origin kept the
  merged one. A merged branch that got new commits is still a parent.
- A branch counts as merged once the default branch has all its commits: through a merge, rebased under new
  ids, or as one squash commit. A squash edited while merging can't be told apart from new work, so Update
  stops and says so.
- After the bottom PR merges, Update lands the next branch on the default branch with only its own commits.
  If its PR still points at the merged branch it shows **wrong target**, with **Retarget**.
- When a PR merged into its parent branch instead of the default one, the stack offers fixes: Keep, Undo or
  Fold. Unlike Restack and Update, these can rewrite or push branches on origin.
- It says when a branch is checked out in another worktree, and warns when its parent is gone and not merged.
- While a build runs and the panel is in view, PRs are read again every 30 seconds.

The list shows every stack with a local branch or an Orca workspace on this machine. One that's only on
origin is left out, and one with no workspace and no commit in 30 days folds under **older stacks**.

None of a stack's branches has to be checked out for Restack, Update, Push or Close out. Workspaces that are
open on a branch Restack or Update moves get its new files.

</details>

<details>
<summary>Stacks in several repos</summary>

Number the branches as one sequence: `APP-67_1` in catalog, `_2` to `_6` in dashboard. Each repo's branches
are their own chain, and its lowest one targets that repo's default branch whatever its number.

- Update, Restack, Push, Retarget and the fixes run in the repo whose tab is open, whichever workspace is
  focused. The tabs lock while one runs.
- An amber dot on a tab means a branch there is behind or not pushed.
- Close out waits until every repo's PRs are merged or declined, and says which repo it's waiting for.

</details>

<details>
<summary>Stacks that aren't yours</summary>

A colleague's stack you checked out to review is listed too. Stacks are sorted by who authored the commits
that aren't on the default branch yet, so restacking someone's branches doesn't make them yours.

- **Yours:** every commit is by the repo's `user.email` or one of **Your other git emails**. If none of them matches
  a commit in a repo, its stacks aren't sorted, and the list says so.
- **Shared:** yours and someone else's. Its page asks whose it is; choose **Mine** or **Not mine**.
- **Not mine:** none of the commits are yours.

On a stack that isn't yours, or a shared one you haven't claimed, Push asks first and Close out isn't
offered. Restack and Update work as usual, since they only move local branches.

**Forget on this machine…** takes a stack that isn't yours, or one you marked **Not mine**, off your machine.
It moves workspaces off the branches, then deletes the local copies. With the experimental setting on,
**Remove these workspaces** starts ticked, so untick it to keep them. A copy with
commits origin lacks is kept, with **Delete anyway** after the run. It never touches origin or the PRs.

</details>

<details>
<summary>Close out, step by step</summary>

1. **Check.** Fetches each repo and reads the PRs again. Nothing changes yet.
2. **Review.** What each step will do, and why anything is kept.
3. **Mark workspaces Completed** on Orca's board. Only with the experimental setting on.
4. **Move checkouts off their branches,** since git can't delete a checked-out branch. The repo's main folder
   switches to the default branch, fast-forwarded to origin's when it can be, and each workspace is detached at origin's copy of it. With the experimental
   setting on, you can tick **Remove these workspaces** instead: Orca runs the repo's archive script, stops
   the terminals and deletes the folder, ignored files included. A failing script stops the run. A workspace
   with uncommitted changes stays where it is either way.
5. **Clean up branches.** Deletes each merged branch locally and on origin, only at the tip the check saw, and
   prints a command to restore it.

It keeps a branch that:

- is still checked out
- has commits that aren't in its PR or the default branch
- moved since the check
- has an open PR into it (origin's copy stays)
- was declined, unless you tick **Delete anyway**

After the run, a local copy kept for its unmerged commits gets **Delete anyway**, which asks once more.
Origin's copy is never deleted that way. If a step fails the run stops, and **Check again and retry** carries
on from there.

</details>

<details>
<summary>Development</summary>

```sh
npm install      # dev tooling only; the plugin has no dependencies and no build step
npm test         # needs the Orca desktop app, for its orca CLI
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the dev loop, the rules and a map of the code. Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

</details>

## Support Stacked PRs

Stacked PRs is free and open source. If it saves you time, you can
[leave a one-time tip or sponsor it monthly](https://github.com/sponsors/J-HernandezInzunza) on GitHub
(the **Sponsor** button at the top of this page).

## License

[MIT](LICENSE).
