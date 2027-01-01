# Contributing to Stacked PRs

## Setup

The [Orca](https://orca.dev) desktop app (its `orca` CLI runs the tests and loads the plugin), and Node 20.6
or later for the dev tooling:

```sh
git clone https://github.com/J-HernandezInzunza/orca-stacked-prs.git
cd orca-stacked-prs
npm install                       # dev tooling only: typescript, @types/node
npm test
```

The plugin itself has no build step and no dependencies: Orca loads `src/` as it is.

## Commands

| Command | Does |
|---|---|
| `npm test` | `orca plugin test .`: every `*.test.ts(x)`; discovery tests run against real throwaway repos (`src/testing/fixture.ts`) |
| `npm run test:random` | plays 100 random runs on throwaway stacks and says what broke a rule (see below); needs Node 24, not Orca |
| `npm run typecheck` | `orca plugin types .`, then `tsc` |
| `npm run check` | renders the panel once per scenario in `src/panel.check.ts` |
| `npm run validate` | checks the manifest and the files it lists |
| `npm run shots` | regenerates the listing images (see below) |
| `npm run web` | the web panel in your browser, on made-up stacks (see below) |
| `npm run practice` | makes a practice repo beside this one, to try Restack, Push and Update in Orca away from real branches |
| `npm run web:check` | plays that panel through loading, failing and recovering in Chrome, and fails if anything jumps |
| `npm run web:record` | films it into `.orca/web-film/film.mp4`; needs Chrome and ffmpeg |
| `orca plugin dev watch .` | loads this folder into Orca; Ctrl-C unloads it |
| `orca plugin dev request . stack.get --json` | calls the worker as the panel would |

CI runs validate, typecheck, test and check on a pinned Orca release (`.github/workflows/ci.yml`).

## Rules

- **Test first.** A test fails before the code that makes it pass.
- **No real network, no real CLIs in tests.** Bitbucket is a fake `fetch`, `gh` and `orca` are stand-ins on
  `PATH`. A test that reached the real ones would read your PRs or change your Orca board.
- **Destructive git runs in throwaway repos** (`src/testing/fixture.ts`), never in this one.
- **Invented data only.** Fixtures, examples and screenshots use made-up keys and repos. Never commit a
  real repo name, ticket, token or a screenshot of real work.
- **Inside Orca's plugin API by default.** Anything that goes around it gets its own setting, off by
  default, whose description is the person's consent (see `orcaCli`).
- **The worker checks; the panel asks.** Every request is re-derived from git and the PR host; the panel's
  copy can be minutes old.

[AGENTS.md](AGENTS.md) has the longer notes: why things are the way they are, and what the code and types
won't tell you.

## Code map

- `src/stack.ts`: stack discovery from git.
- `src/restack.ts`: Restack, Update from base, Push, and the merged-PR fixes.
- `src/aside.ts`: the temporary folders a stack is rebased in, and Claude Code's for a conflict in one that isn't checked out.
- `src/move.ts`: moves the branches once a rebase went well, and updates the workspaces that are open on them. Its header says in what order and why.
- `src/workspace.ts`: what `move.ts` does to one workspace: taking it to another commit without losing anything in it.
- `src/move-notes.ts`: the notes that let a move that was cut off be finished.
- `src/worktrees.ts`: the repo's worktrees, as git lists them.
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
- `src/worker.ts`: answers the panel's requests. Each names the stack by its key, and a per-repo one may name the repo; the worker reads it in that repo, else the focused folder's when it has the key, else the first of Orca's repos that does. A name no repo with the key has, or two repos share, is refused. Restack, Update and the fixes run from a worktree with one of the stack's branches checked out when there is one, and from the stack's home (`stackHome`) otherwise.
- `src/panel.tsx`: the panel. Reloads on load, when shown again, on workspace change and on Refresh. Refresh, like a workspace's first look, fetches from origin and shows the stack as checking until the PRs read after the fetch land (Update waits for the fetch, and the base card says it's checking origin); a first look reads git before the fetch, so the stack, or the list when the workspace isn't on one, shows while it runs. The list's PRs are read alongside the fetch; after it, the list is read from git again and only stacks whose repos or branches it changed are read again, since their counts include origin's branches. Other reloads keep what's on screen until their answer does. After an action, its result shows and the buttons free once git is read again, without waiting on the PRs read after it. A workspace change follows the focus again. A stack in several repos also reads its other repos' tabs from git, and every repo's PRs for Close out.
- `src/jira.ts`: the Jira Cloud team the Atlassian page saves, and a key's ticket link. No Node imports.
- `src/names.ts`: the `<KEY>_<n>` name rule, shared by the worker and the panel.
- `src/protocol.ts`: the panel/worker contract.
- `src/testing/`: throwaway git repos (`fixture.ts`), random runs on them (`random*.ts`, see below), fakes for Bitbucket's API and `gh`, and the invented machine the listing images are drawn from (`showcase.ts`).
- `tools/shots.mjs`: regenerates `assets/` from that machine (see below).

## Random runs

Most tests play one story. `npm run test:random` makes stories up: a random stack, then 25 random steps in which
you, a teammate or the plugin does something, like an amend, an edit you don't commit, a squash-merged PR, or a
Restack that's killed halfway. After each step it checks the rules, such as:

- no commit and no uncommitted change of yours is lost, and no commit of a teammate's on origin
- the branches all move or none do
- after a Restack each branch is on the one below it, and another Restack moves nothing
- every workspace is still on its branch, and no temporary folder is left

`npm test` plays six short ones, always the same. When a run breaks a rule, it's shortened to the steps it needs and
ends with the command that plays just those again:

```sh
npm run test:random                          # 100 runs from a new seed, on every core
npm run test:random -- --runs 500 --seed 1   # more, and the same ones each time
```

| File | What it does |
|---|---|
| `random-steps.ts` | the steps, and playing, shortening and replaying a run. A new kind of step goes here |
| `random-stack.ts` | what you made so far, and the rules that compare it with git |
| `random.ts` | choices that come out the same for the same seed |
| `tools/random.mjs` | the command |

## The web panel

`src/web/` is the panel being rewritten as a web page, beside the one in `src/panel.tsx`. It asks the same worker the same questions.

| File | What it does |
|---|---|
| `main.ts` | connects the rest to Orca |
| `loader.ts` | when each part of a stack is read, and what stays on screen meanwhile |
| `lister.ts` | the same for the list of every stack |
| `closer.ts` | closing a stack out: checking what would happen, then doing it one row at a time |
| `owner.ts` | whose a stack is, when it has someone else's commits |
| `next-step.ts` | which button comes next, and what's in a push's way |
| `agent.ts` | Claude Code on a conflict: how it's doing, and what it says |
| `repairs.ts` | what one press can put right about a stack's PRs |
| `accounts.ts` | Bitbucket's account and the Jira team |
| `page.ts`, `list-page.ts`, `closing-page.ts`, `accounts-page.ts` | what each page shows for what's been read, as plain data |
| `view.ts`, `list-view.ts`, `closing-view.ts`, `accounts-view.ts`, `panel.css`, `index.html` | put that on screen by changing only what differs |
| `parts.ts`, `rows.ts` | what every view draws with: words that fade, and rows that slide |
| `buttons.ts`, `runner.ts`, `result.ts` | which actions can run, running one, and what it left to say |
| `memory.ts` | what each workspace and the list last showed, and where the panel was, for when it's reopened |

Orca has no event for a branch switched, committed to or pushed outside the panel. So the page asks the worker for git's mark each second (`gitMark` in `src/stack.ts`, one cheap git command) and reads the stack when it's another one.

In a plain browser, `src/testing/web-stage.ts` stands in for Orca and answers from the showcase's stacks.

## Listing images

`assets/` holds the icon, cover and screenshots `orca-plugin.json` lists. They're drawn from the real panel
on one invented machine (`src/testing/showcase.ts`, the `showcase-*` scenarios in `src/panel.check.ts`),
so they agree with each other. After a UI change, regenerate them before tagging a release:

```sh
npm run shots                     # minimize Orca's window first; needs Chrome, Chromium or Edge
npm run shots -- --stage-only     # restage the last panel shots, after editing the copy in tools/shots.mjs
```

The panels' width is fixed in the script, but the images follow Orca's zoom: set it one step in from 100%
(Cmd+0, then Cmd and + once) before minimizing, so they match the ones already listed.

The script checks each image against the listing's limits and fails on one that's over.

The tools-showcase site uses larger panels, which follow Orca's zoom. To make them:

1. Zoom Orca to about 200% (Cmd+0, then Cmd and + eight times), on a tall screen if you have one.
2. Minimize Orca's window.
3. Run `npm run shots -- --site <dir>`. It writes `list`, `stack`, `repos`, `conflict` and `resolved`, each
   as `-light.png` and `-dark.png`, and stops at the first one under 800 px wide.
4. Restore Orca and press Cmd+0.

## Releasing

1. Regenerate the images if the UI changed, and add a CHANGELOG entry.
2. Bump `version` in `orca-plugin.json`, merge, then tag `main`: `git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`.
3. orca.dev lists what's at the newest tag. A tag can't be moved, so a fix is a new version.

`main` takes changes only through pull requests.
