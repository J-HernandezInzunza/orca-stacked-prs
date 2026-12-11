# Stacked PRs

[![CI](https://github.com/J-HernandezInzunza/orca-stacked-prs/actions/workflows/ci.yml/badge.svg)](https://github.com/J-HernandezInzunza/orca-stacked-prs/actions/workflows/ci.yml)

An [Orca](https://orca.dev) plugin for stacked branches: a ticket's work split into `<KEY>_1`, `_2`, `_3`, each PR targeting the one below. The right sidebar shows every stack on this machine, and each stack's branches on their parents with their PRs and CI, from GitHub or Bitbucket. It restacks after a fix, updates from develop, pushes with a lease, and closes a stack out once it's merged.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-dark.png">
  <img alt="The list of stacks beside a three-branch stack with open PRs and their CI." src="assets/screenshot-light.png">
</picture>

## Install

Open its page at [orca.dev/plugins/J-HernandezInzunza/orca-stacked-prs](https://orca.dev/plugins/J-HernandezInzunza/orca-stacked-prs) and choose **Open in Orca**. Or in Orca, **Settings → Plugins**: add the community catalog once with **Add marketplace** (URL `https://github.com/stablyai/orca-community-plugins.git`, ref `main`), then search for **Stacked PRs** and choose **Install**. From a terminal:

```sh
orca plugin install J-HernandezInzunza/orca-stacked-prs
```

Then open **Stacked PRs** in the right sidebar.

## What it needs

- **git**, and branches named `<KEY>_<n>` (`PROJ-12_1`, `PROJ-12_2`, or `fix-tax_1`). That's the whole convention.
- **For PRs and CI** (optional; the stack, Restack, Update and Push work without them):
  - **GitHub:** [`gh`](https://cli.github.com), logged in (`gh auth login`).
  - **Bitbucket Cloud:** an Atlassian API token, entered once in the panel (**Connect Bitbucket**). It needs `read:account`, `read:user:bitbucket`, `read:repository:bitbucket`, `read:pullrequest:bitbucket` and `write:pullrequest:bitbucket`. The plugin keeps it in Orca's encrypted secrets.

## Settings

In **Settings → Stacked PRs**:

- **Your other git emails:** emails you've also committed under, so your stacks are told from colleagues' (see [Stacks that aren't yours](#stacks-that-arent-yours)).
- **Mark and remove workspaces through Orca's CLI (experimental)**, off by default. Orca's plugin API can't mark a workspace Completed or remove it yet, so with this on, Close out runs the `orca` CLI to do both. It goes around the plugin API and can break after an Orca update; turning it on is your consent to that. Off, Close out still moves workspaces off their branches and deletes the branches.

Bitbucket and Jira are set on the panel's **Atlassian** page (the plug icon on the list), since Orca's settings can't hold a token or show whether it works.

## How it works

A right-sidebar panel for stacked branches (`<KEY>_1`, `_2`, ...). It opens on the focused workspace's stack, with **← All stacks** above; a workspace that isn't on a stack opens on the list. The repo it shows is named under the title, and a ticket whose branches are in several repos gets a tab per repo (see [Stacks in several repos](#stacks-in-several-repos)). Each stack shows its branches bottom to top: each branch's parent, commits ahead and behind it, and whether it's pushed. It follows one convention: `_1` targets the default branch (`develop`, else `main` or `master` on origin), `_n` targets `_<n-1>`, and a parent that merged falls through to the default branch, whether or not origin kept its branch (GitHub keeps merged branches unless the repo deletes them). A merged branch that got commits after the merge is still a parent. A branch counts as merged once the default branch has every commit of its own, through a merge or under new ids (rebase-merged, or a one-commit squash); a squash of several commits can't be told apart from new work. It warns when a stack branch is checked out in another worktree, or when a parent is gone and not merged. Each open PR's pill sits at its card's top right, with its CI under it (failed, running or passed), which opens the build; while a build runs and the panel is in view, the PRs are read again every 30 seconds until it finishes. PRs and CI come from origin's host: Bitbucket through its API, with an Atlassian email and a scoped Bitbucket API token the plugin keeps in Orca's encrypted secrets, or github.com through `gh`, which must be logged in. When a Bitbucket stack's PRs can't be read because no token is saved, or Bitbucket rejects the saved one, the list says so above the stacks (their pills read **not connected** or **token rejected**) and the stack says so at its top, each with **Connect**. That opens the **Atlassian** page (also the plug icon beside Refresh on the list): your Atlassian email and an API token with the scopes it lists, checked with Bitbucket before it's saved. Once connected, the page says which email it's connected as and that a token is saved, never the token, with **Replace token** and **Disconnect**. The same page sets your **Jira** Cloud team: type the part before `.atlassian.net`, and a stack whose key is an issue key (`PROJ-123`) links to its ticket. Empty, no links. One **Save** at the bottom saves both. A PR closed without merging reads as declined on Bitbucket and closed on GitHub.

## All stacks

The list has every stack with a local branch or an Orca workspace in Orca's repos on this machine; one only on origin is left out. Each stack is a card: its key with a pill per PR state (open, merged, declined or closed, without a PR) on the right, a spinner beside them while its PRs are read, and its repo, branches and workspaces under it. A stack in several repos has a line per repo instead, each with its own pills (see below). The focused stack's card has the accent border, and the header counts the stacks shown. Stacks with no workspace and no commit in 30 days fold under **older stacks**. Your stacks come first, ready to close out ahead of the rest; then **Shared** and **Not mine** (see below). PRs are counted from each repo's host, a few stacks at a time. The list opens grouped by the PRs it last read (kept in the plugin's storage, under `listStatuses`), with those pills and a spinner until each is read again; a pill changes as its PRs land, but cards change group only once every recent stack's are in, so the list settles in one move. Opening a stack shows it until focus moves to another workspace. With none of its branches checked out anywhere, Update and Restack wait, since they check branches out; Push and Close out still work.

## Stacks in several repos

A ticket's stack can carry on across repos, numbered as one sequence (APP-67: `_1` in catalog, `_2`–`_6` in dashboard). The key is still one stack: one card in the list, one Close out, one owner. Each repo's branches are their own chain on that repo's default branch: a repo's lowest branch targets it whatever its number.

- **The list card** has a line per repo: the name over its branches and how many aren't pushed (local branches origin has no copy of, leaving out ones the default branch already has), with that repo's PR pills on the right. Its key row says only **ready to close out**, when every repo's PRs are done.
- **The stack page** has a tab per repo under the title: the repo's name, the branch numbers it holds (`_2–_6`), and an amber dot when one of its branches is behind or not pushed. It opens on the focused workspace's repo, else the first; a tab you choose holds until focus moves to another workspace. A repo's first visit fetches it, and Refresh fetches only the repo shown.
- **Update, Restack, Push, Retarget and the fixes run in the repo on screen**, whichever workspace is focused. The tabs lock while one runs or Claude Code is resolving a conflict, since both act in the repo they started in.
- **Close out** waits until every repo's PRs are merged or declined. On a finished repo's tab while another isn't, it's disabled with what it waits for under it ("Waits for dashboard: 6 open PRs.").

## Stacks that aren't yours

A colleague's stack you checked out to review is listed like any other, since its branches are local. The list sorts stacks by who wrote them: the commits on their branches that aren't on origin's default branch yet, by author email. A stack whose commits all reached the default branch through merge commits is judged by its branch tips' authors. Authors, not committers, so restacking someone else's branches doesn't make them yours.

- **Yours:** each repo's `user.email`, plus **Your other git emails** in Settings → Stacked PRs (one per line). If none of them matches a commit in a repo, its stacks aren't sorted, and the list says so.
- **Not mine:** none of the commits are yours. The card says who wrote it.
- **Shared:** yours and someone else's, with the split on the card ("you 2 · Dana 4"). Its page asks whose it is, with **Mine** and **Not mine**; the claim is saved and files the stack in that group, and **Undo** takes it back. A claim counts only while the stack is shared, and is dropped once nothing of the stack is left.

On a stack that isn't yours (not mine, or shared and unclaimed), nothing permanent happens without you: it never reads ready to close out, Close out isn't offered (on a shared stack it waits for a claim), and **Push** asks first, naming whose branches it rewrites on origin. Update and Restack work as usual; they only move local branches.

**Forget on this machine…**, on a stack that isn't yours or one claimed as not yours, takes it off this machine. It runs through the same check, review and steps as Close out:

1. **Move checkouts off their branches**, as Close out does. **Remove these workspaces** starts ticked.
2. **Delete local branches.** A local copy goes when origin's copy has all of it (with no origin copy, when the default branch does). One with commits origin lacks is kept, with how many, and gets **Delete anyway** after the run.

It reads no PRs, marks nothing Completed, and never touches origin's branches or the PRs. The worker refuses it on a stack with your commits.

The worker runs `git` in the workspace's folder. Reading the stack never fetches; Fetch, Update, Push and the merged-PR fixes (Keep, Undo, Take origin's, Fold) do, and they rewrite or push branches. Close out deletes merged branches and marks workspaces Completed, and removes them when you tick it. It also reads the stack's PRs, can retarget one, and starts Claude Code in a terminal to resolve a rebase conflict.

- `src/stack.ts`: stack discovery from git.
- `src/restack.ts`: Restack, Update from develop, Push, and the merged-PR fixes.
- `src/tree.ts`: turns the stack and its PRs into the panel's per-branch cards and badges, and a repo's tab (`repoTab`).
- `src/stack-list.ts`: the stacks list: which stacks fold away as older, whose each stack is (`ownership`, with claims), how they group, and each card's pills and line, or lines per repo (`repoLine`).
- `src/authors.ts`: counts a repo's stack commits by author, yours by `user.email` and the emails setting.
- `src/closeout.ts`: Close out's plan: when it's offered, and what happens to each workspace and each copy of a branch, across every repo with the stack's key. Also Forget's plan (`planForget`), local copies only.
- `src/closeout-view.ts`: when the toolbar offers Close out (`closable`, and `closeOutWait` for a stack's other repos), and how the review words each workspace and branch.
- `src/closeout-panel.tsx`: Close out's view: the check, the review and the run, drawn from the panel's state.
- `src/cleanup.ts`: deletes one local or origin copy of a branch, only at the tip Close out checked, and returns the command that restores it.
- `src/orca-cli.ts`: marks a workspace Completed, or removes it after the repo's archive script, through the `orca` CLI, since the plugin API can't (see AGENTS.md).
- `src/pr-host.ts`: the PR model the rest of the plugin reads, which of a host's PRs stands for each stack branch, and each host's words. No Node imports, so the panel reads it too.
- `src/hosts.ts`: which PR host a repo's origin is on, and whether it can be reached: Bitbucket connected, gh installed.
- `src/bitbucket.ts`: reads the stack's PRs with their CI, and retargets one, through Bitbucket Cloud's REST API.
- `src/github.ts`: the same for GitHub, through `gh`.
- `src/run.ts`: runs the executables the worker shells out to.
- `src/worker.ts`: answers the panel's requests. Each names the stack by its key, and a per-repo one may name the repo; the worker reads it in that repo, else the focused folder's when it has the key, else the first of Orca's repos that does. A name no repo with the key has, or two repos share, is refused. Restack, Update and the fixes run in a worktree with one of the stack's branches checked out.
- `src/panel.tsx`: the panel. Reloads on load, when shown again, on workspace change and on Refresh. Refresh, like a workspace's first look, fetches from origin and shows the stack as checking until the PRs read after the fetch land (Update waits for the fetch, and the base card says it's checking origin); a first look reads git before the fetch, so the stack, or the list when the workspace isn't on one, shows while it runs. The list's PRs are read alongside the fetch; after it, the list is read from git again and only stacks whose repos or branches it changed are read again, since their counts include origin's branches. Other reloads keep what's on screen until their answer does. After an action, its result shows and the buttons free once git is read again, without waiting on the PRs read after it. A workspace change follows the focus again. A stack in several repos also reads its other repos' tabs from git, and every repo's PRs for Close out.
- `src/names.ts`: the `<KEY>_<n>` name rule, shared by the worker and the panel.
- `src/protocol.ts`: the panel/worker contract.

## Restack or Update from develop

Both rebase each branch above the lowest one onto its parent, moving only its own commits, so a fix on any branch reaches the ones above it. Update also fetches and moves the lowest branch onto `origin/develop`. Neither loses commits: a conflict aborts and puts every branch back, and nothing is pushed until Push.

- **Restack** to ship just your fix: only the branches above it get rewritten, so the other PRs stay quiet.
- **Update from develop** to also catch up with develop, or when Push says develop moved. Every branch is rewritten and force-pushed, and conflicts with the new develop commits can come up.

## Close out

Once every PR of a stack of yours is merged or declined, **Close out stack…** takes Restack and Push's place. It covers every local repo with the stack's key, so a ticket split across repos closes out together, and on such a stack it waits for every repo's PRs.

1. **Check.** Fetches each repo and re-reads the PRs. Nothing changes yet.
2. **Review.** What each step will do, and why anything is kept.
3. **Mark workspaces Completed** on Orca's board, through the `orca` CLI. Only with the experimental setting on; off, this step isn't there.
4. **Move checkouts off their branches.** Git can't delete a checked-out branch, so the repo's main folder switches to the default branch, brought up to origin's first when that's a fast-forward, and each of the stack's workspaces is detached at origin's (the main folder usually has the default branch, and git won't check it out twice). With the experimental setting on, tick **Remove these workspaces** to remove each one instead: Orca runs the repo's archive script, stops its terminals and deletes its folder, ignored files included. A failing script stops the run on that workspace; fix it and retry, or untick and retry to detach it. One with uncommitted changes stays where it is either way.
5. **Clean up branches.** Deletes each merged branch locally and on origin, only at the tip the check saw, and prints a command to restore it. A copy counts as merged when its tip is in the PR, or when every change on it is in the default branch under some commit (a rebased or squashed merge). One with commits that aren't anywhere is kept, with how many; once Close out has run, its local copy has **Delete anyway**, which asks once more first. Origin's copy is never deleted that way.

Each step and each row shows a spinner while it runs, then ✓ or !. A step folds to one line once it's done, or from the start when it has nothing to do; one that keeps something stays open to say why. Once the run finishes, Back at the top is the only button left, and once nothing of the stack is left it goes to the list. The panel stays on the stack while its own workspace moves off it. It keeps a branch that's still checked out (uncommitted changes, a worktree Orca doesn't list, or no default branch to move to), has commits its PR didn't merge, moved since the check, or still has an open PR into it. A declined branch is deleted only if you tick **Delete anyway**. A failure stops the run; **Check again and retry** carries on from there.

## Develop

```sh
npm install                       # dev tooling only: typescript, @types/node
npm test                          # orca plugin test .; discovery tests run against real throwaway repos (src/testing/fixture.ts)
npm run typecheck                 # orca plugin types ., then tsc
npm run check                     # renders each scenario in src/panel.check.ts
npm run validate
orca plugin dev watch .           # loads this folder into Orca; Ctrl-C unloads it
orca plugin dev request . stack.get --json
```

### Listing images

`assets/` holds the icon, cover and screenshots `orca-plugin.json` lists. They're drawn from the real panel on one invented machine (`src/testing/showcase.ts`, the `showcase-*` scenarios in `src/panel.check.ts`), so they agree with each other. After a UI change, regenerate them before tagging a release:

```sh
npm run shots                     # minimize Orca's window first; needs Chrome, Chromium or Edge
npm run shots -- --stage-only     # restage the last panel shots, after editing the copy in tools/shots.mjs
```

The script checks each image against the listing's limits and fails on one that's over.
