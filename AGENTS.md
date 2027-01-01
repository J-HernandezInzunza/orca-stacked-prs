# stacked-prs: notes for agents

Read [README.md](./README.md) for what the plugin does and [CONTRIBUTING.md](./CONTRIBUTING.md) for its dev loop and code map. This file holds what the code and types won't tell you.

## The panel names the stack; the worker checks it

Every request but `stack.get` carries the stack's `key`, and per-repo ones (`stack.get` too) may carry its `repo`, by Orca's project name. The worker finds the repo with that key's branches (the named one, else the focused one, else Orca's projects) and re-derives everything from git and the PR host, so the key and the repo are requests, not trust. A repo name that no repo with the key has, or that two repos share, is refused rather than guessed. Close out, Forget, `stacks.status` and ownership stay across every repo with the key. Restack, Update and the fixes run from a worktree that has one of the key's branches checked out, so that `current` is that one, or from the stack's home when none has. They rebase in neither (see Rebasing below). Close out holds its key while it's open, because moving the focused workspace off its branch changes what focus says.

On a conflict, the `conflicts` setting decides Claude Code's part: `ask` (default) returns the conflict with `claude: 'available'` and starts nothing; `auto` starts it at once; `never` returns `claude: 'off'`. Without `claude` found it's `missing`. `claude.ts` looks on `PATH`, then the usual install places, then each nvm Node version's bin (newest first: nvm keeps globals per version, often not the default one), volta, asdf and bun, and last asks the interactive login shell (5 s limit), since Orca opened from the Dock doesn't get the shell's `PATH`. The panel's **Resolve with Claude Code** sends `agent.resolve`, which redoes the rebase from git to reproduce the conflict rather than trusting the panel's plan, and the terminal runs the `claude` the worker found, so it needs no `PATH` of its own.

The panel sends the repo on screen with every per-repo request (`shownTarget()`), and a run keeps the repo it started in: the repo tabs lock while an action runs or Claude Code resolves, and the agent's state remembers its repo, so `agent.alive` and `repo.clean` look there after a reload.

## Which branch is the base

`resolveBase` (`stack.ts`) is the only place that picks a repo's base; the stack, the list and Close out all call it, so they can't disagree.

- origin/HEAD comes last on purpose. A clone keeps the one it was made with, so after a rename from `master` to `main` it can still say `master`, and teams on develop often leave the host's default at an old `master`. Any earlier, Update would rebase onto that.
- A dead `develop` in a `main` repo still wins. Don't guess at it: right after a release, a live `develop` can look the same. The person sets `git config stacked-prs.base` instead.
- A `stacked-prs.base` origin lacks is no base, never a fallback. With no base, authors can't be counted and uncounted reads as yours, so `refusedFor` refuses Close out and Forget.

## Whose a stack is

- The worker counts each stack's authors (`authors.ts`, one `git log --source` per repo over the listed keys' refs only) and sends them with `stacks.list` and `stack.get`. The panel's `ownership()` (`stack-list.ts`) turns them into mine, shared or not mine; the worker uses the same function for its refusals.
- You are each repo's `user.email` plus the `emails` setting (`settings:own`). People commit under several emails (work, personal, an old job), so one isn't enough; a repo where none matches anything isn't sorted, rather than marking every stack someone else's.
- Claims live in the plugin's storage under `claims` (`storage:own`), written by the panel's `atom('claims', {}, { persist: 'storage' })` and read by the worker with `orca.storage.get('claims')`. A claim counts only while the stack is shared, so a stale one can't make a colleague's stack yours.
- The worker never takes ownership from the panel: `closeout.check`, `closeout.complete`, `closeout.release` and `closeout.delete` each re-derive it (`refusedFor`) and refuse Close out on a stack that isn't yours, and Forget on one that is. Push's confirm is panel-only: it asks, it doesn't refuse.
- Forget is Close out with `mode: 'forget'`: the same check, view and run, with `planForget` in place of `planCloseOut`, no PRs read, no step 1, and origin's copies `{ action: 'skip' }`. `closeout.delete` in that mode refuses origin outright.
- Worker and panel tests grant `settings:own` and `storage:own`, as the manifest does. The fixture sets the clone's `user.email`, so the worker never reads the machine's own.

## Orca's plugin API can't change a workspace's status or remove it

The host API (`.orca/types/orca-host`) can list, create, open and rename workspaces, but has no call to set a workspace's board status or remove one. Close out needs both, so the worker shells out to the `orca` CLI instead:

```sh
orca worktree set --worktree path:<path> --workspace-status completed
orca worktree rm --worktree path:<path> --run-hooks --json     # only when the person ticks Remove these workspaces
```

- It's opt-in: the `orcaCli` setting, off by default, whose description is the person's consent. Off, the worker refuses `closeout.complete` and `closeout.release` with `how: 'remove'`, `closeout.check` has no CLI step and plans no workspaces to mark (`cli: false`), and the panel drops step 1 and Remove, says where to turn them on, and counts its steps from the move. Core features stay inside the plugin API and git; anything new that goes around the API gets its own setting like this one.
- The worker is a trusted worker (plain Node with the user's access), so this works, but it is outside the plugin API and can break on an Orca update. Every CLI call lives in `src/orca-cli.ts`, so there's one place to fix.
- The worker may not inherit the shell's `PATH`, so `findOrcaCli` falls back to `/Applications/Orca.app/Contents/Resources/bin/orca`.
- Some CLI errors carry only a code as their message (`selector_not_found`); `markCompleted` reports the envelope's first next step instead.
- `--worktree current` and `active` are refused by `worktree rm`; always pass an explicit selector. Use `path:` from `workspace.list`.
- The plugin removes a workspace only when the person ticks **Remove these workspaces**, and never the main folder. It removes in place of detaching (step 2), before step 3 deletes the branch, so the archive script sees the workspace on its branch, as it would from Orca's own Delete.
- Always pass `--run-hooks`: without it the CLI skips the archive script and only warns. Never pass `--force`, `--delete-branch` (step 3 deletes with its own lease and PR checks) or `--allow-failed-archive-hook`: a failing script is the person's to fix, or to untick and detach instead.
- What `--run-hooks` runs (Orca 1.4.284, read from its runtime and tested): the repo's Settings → Repository archive script, which replaces `orca.yaml`'s under the default command-source policy, else `scripts.archive` from `orca.yaml` in the repo's **main folder**. An `orca.yaml` only on the workspace's branch never runs. The script runs with the workspace as cwd and times out after 120 s. A failure exits 1 with `worktree_archive_hook_failed` and removes nothing; its message ends with the script's output.
- Orca runs the archive script before git's own clean check, so `closeout.release` refuses a dirty workspace itself before calling the CLI. Otherwise the script would run and the delete would then fail.
- Removal keeps the local branch and stops the workspace's terminals. Removing the focused workspace doesn't move Orca's focus; the panel stays on the stack, which Close out holds by its key anyway.
- If Orca adds a host call for this, switch to it and drop the CLI path.

## Testing what the CLI does

Tests never call the real CLI. `src/orca-cli.test.ts` runs a stand-in `orca` script directly, and `src/worker.test.ts` puts one first on `PATH` (`fakeOrcaOnPath`), since the worker finds the CLI through `PATH`. A test that reached the real one would change the user's board. To see the real effect:

```sh
orca worktree list --json        # each workspace's "workspaceStatus": todo, in-progress, in-review, completed
orca worktree set --worktree path:<path> --workspace-status in-progress   # put it back after
```

Note the status before you change it, and restore it when you're done. Only touch a workspace the user pointed you at. To try removal, make a throwaway workspace (`orca worktree create --name <n> --branch <b> --base-branch <default> --setup skip --no-parent`) and put a test archive script in the main folder's `orca.yaml`, uncommitted, removing it after.

## PR hosts

`hosts.ts` picks the host from origin's URL: bitbucket.org goes through Bitbucket Cloud's REST API with the credentials in the plugin's secrets (`bitbucket`: `{ email, token }`), github.com through `gh`. Each adapter (`bitbucket.ts`, `github.ts`) only translates its API or CLI into `pr-host.ts`'s shapes; the rules (which PR stands for a branch, each host's words) live in `pr-host.ts`, which has no Node imports because the panel reads it too. Adding a host is one adapter, one branch in `prHost`, and an entry in each `Record<HostName, …>` table, which the compiler points at.

The Atlassian page is the only way credentials get saved, since `secrets.set` runs only from plugin code. The panel sends the email and token in `bitbucket.connect` and empties the token field first; the worker checks them with `GET /2.0/user` and saves them only on a 200. The token never comes back to the panel, not even in part: `bitbucket.status` (also checked with `GET /2.0/user`) answers with the email and a state, and no atom or storage key holds the token beyond the field. A 401 on a later read is `reason: 'rejected'`, and the secret stays until it's replaced or disconnected. A repo's unread PRs carry `reason` and `host` up into `stacks.status`, so the list can say which stacks need Bitbucket and why. Orca's plugin settings can't show any of this (plain values only, no read-only or secret fields), so the connection's state lives on the panel's Atlassian page, opened from the callouts and the list header's plug icon. That page also holds the Jira Cloud team ticket links go to (`jiraTeam` in the plugin's storage, written by a persisted atom; `jira.ts` keeps only the part before `.atlassian.net` and refuses anything else, so self-hosted Jira gets no links). The page has one Save: the Jira team first (local), then Bitbucket's email and token when its form is open, each section showing its own failure. With `secrets.protection` `unavailable`, signed-out PRs carry `noKeyStore` and the panel offers no form.

Tests never reach Bitbucket or call the real `gh`. Worker tests swap `globalThis.fetch` for `testing/fake-bitbucket.ts` (`useBitbucket`), and their `mockHost` carries Bitbucket credentials unless a test's `secrets` override them. Tests never call the real `gh`. `findGh` falls back to `/opt/homebrew/bin/gh` and `/usr/local/bin/gh`, so a worker test that sets a github.com remote without a fake would reach the user's logged-in `gh`. In `worker.test.ts`, set one only through `onGitHub`, which puts `testing/fake-gh.ts` first on `PATH` before the remote changes. Unit tests give `findGh` and `prHost` a stand-in `exists`.

## Rebasing, and whose folder it happens in

Restack and Update never rebase in a workspace. Two files share the work:

- `aside.ts` makes a worktree for the run in `.claude/worktrees/stacked-prs` of the repo's main folder. Orca leaves `.claude/worktrees` out of its workspaces (`agent-scratch-worktrees.ts` in its source), and Claude Code may write there, unlike in the rest of `.claude`. A `.gitignore` of `*` in it keeps git status quiet. Anywhere else, Orca can show it as a new workspace. It's on a detached HEAD with almost no files checked out (`withoutFiles`), which a rebase doesn't need until it conflicts. One that was killed has changed nothing, and its folder (`run-<pid>-<n>`) goes the next time a stack is read.
- `move.ts` moves the branches once every rebase went well, and brings the workspaces that are open on them along. The order in its header is what keeps the person's work safe: don't move a branch while a workspace is on it, since its files then look like edits that undo the move. `moveBranches` is the only thing that should move one. Its notes (`move-notes.ts`, in `.git/stacked-prs-moves`) let the next read put a workspace back after a crash. The merge fixes use it too.
- A change that isn't committed stops a run before it starts. One that's saved while it runs comes along when it's not in the way, and stops it otherwise. That's `git switch`'s doing, so don't swap it for `reset` or `checkout -f`. `switchTo` in `workspace.ts` has the flags that keep ignored files and submodules safe, and knows that git can exit 0 with files missing.
- A rebase of the person's own on one of the stack's branches stops it too: git lists that folder as detached, so `whereRebasing` reads `head-name`.

Claude Code is the exception, since a conflict needs someone to look at it. It rebases the real branches, in the workspace when the stack is open there. Otherwise it gets `claude-<key>` next to the run's folders, which stays while its terminal is open, and after that while something in it is halfway or on no branch. `agent.giveUp` aborts it.

Which commits are a branch's own is `forkPoint` in `stack.ts`. A rebase or an amend gives a commit a new id, so it compares author, author date and subject. Those don't make a commit unique: an agent can make several "wip" commits in one second. Taking one for another drops it with nothing said, so `inBoth` pairs them one to one, and only when they change a file in common.

`isAside` keeps the plugin's folders out of "checked out in". Anything new that reads `listWorktrees` needs it too.

## Git limits that shape cleanup

- Git won't delete a branch checked out in any worktree, so Close out moves each checkout off first (`closeout.release`, planned by `planReleases`): the repo's main folder fast-forwards its local default branch to origin's (`git fetch . refs/remotes/origin/<default>:refs/heads/<default>`, which refuses anything else, so local commits stay) and then runs `git switch <default>`, a workspace runs `git switch --detach origin/<default>` (or is removed, with `how: 'remove'`), since the main folder usually has the default branch and git refuses a second checkout of it. Only the main folder or one of the key's Orca workspaces moves, and only when `git status --porcelain` is empty; anything else keeps its branch, and the panel says "kept" with the reason.
- Fast-forward before switching, not after: this plugin is loaded from its own repo's main folder, so switching to a stale default branch reloads stale plugin code mid-run (it happened: the old code couldn't read GitHub PRs and Close out deleted nothing).
- A detached workspace has `branch: null` in `workspace.list`, so a later check doesn't find it on the key any more. That's expected: it was already marked Completed.
- The main folder (`isMainWorktree`) is never marked Completed, only switched back to the default branch.
- `src/cleanup.ts` deletes a local branch only at the tip the review showed (`git branch -D`, which refuses a checked-out branch), and an origin branch with a lease on that tip (`git push --force-with-lease=refs/heads/<b>:<sha> origin :refs/heads/<b>`). Before an origin delete the worker asks the PR host for open PRs into the branch (Bitbucket's pull request list by destination, or `gh pr list --base <b>`) and keeps it if there are any.
- A copy is in its PR when its tip is the PR's source commit or behind it, or when `git cherry origin/<default> <tip>` lists no `+` (every change landed under some commit). Delete anyway (`closeout.delete` with `anyway`) only takes a local copy the re-check still keeps as `not-in-pr`, at the tip shown; never origin's.
- The worker never trusts the panel's plan for a delete: `closeout.delete` re-reads the repo and its PRs and applies `planCloseOut` again. Keep it that way; the panel's copy can be minutes old.
- A squash of several commits is found by its whole change (`squashedIn` in `stack.ts`): `git commit-tree` writes the branch's tree on its merge base as one commit, and `git cherry` checks the default branch has that patch. So reading a stack writes an unreferenced object, with fixed names and dates so a re-read writes nothing new; it moves no refs. Update then rebases the next branch from its fork point on the squashed one (`mergedBelow` in `restack.ts`), since a plain rebase would replay the squashed commits.
- Branches with destructive tests run against throwaway repos (`src/testing/fixture.ts`). This repo's own stack branches are deleted once merged, so nothing should depend on them; anything that needs a stack builds one in a throwaway repo.

## Releases and listing images

- orca.dev lists what's at a version tag: `version` in `orca-plugin.json`, a `vX.Y.Z` tag, and a CHANGELOG entry move together. Only a new tag changes the listing; a moved tag is refused.
- The images `orca-plugin.json` lists (`icon`, `cover`, `screenshots`) are generated by `npm run shots` (`tools/shots.mjs`) from one invented machine (`src/testing/showcase.ts`): every stack is defined once there and each `showcase-*` scenario focuses a different one, so the images can't contradict each other (`showcase.test.ts` checks the list against each stack's own reads). Never captured from real repos. A new image is a new focus on the showcase, not a new hand-written scenario. A UI change that shows in them gets them regenerated before the next tag. Alt text and captions live in the manifest; the copy on the images lives in the script.
- `orca plugin shot --scenario` needs Orca's window minimized and gives 1x images, so the script runs on a person's machine, not in CI, and stages panels at 1600×1000. Ask the person to minimize Orca before running it.
- CI (`.github/workflows/ci.yml`) unpacks a pinned Orca `.deb` for its CLI and runs validate, typecheck, test and check. Bump `ORCA_VERSION` and `ORCA_DEB_SHA512` together, from that release's `latest-linux.yml`.
