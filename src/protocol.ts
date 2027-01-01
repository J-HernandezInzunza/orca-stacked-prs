// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { HostName, StackPrs } from './pr-host'
import type { CloseOutPlan } from './closeout'
import type { DeleteResult } from './cleanup'
import type { CliResult } from './orca-cli'
import type { FixResult, ProgressEvent, PushResult, RestackResult } from './restack'
import type { KeyedStack, StackResult } from './stack'

/** Why the focused workspace has no folder to read. */
export type NoWorkspace = {
  kind: 'none'
  /** No workspace focused; it's on another host; Orca's workspace list doesn't name its folder; or that folder is gone. */
  reason: 'no-workspace' | 'not-local' | 'unresolved' | 'missing'
}

/**
 * A stack as the panel gets it: what git says, plus where its ticket lives. Read by key, `current` is
 * the branch checked out where Restack would run, or null when no worktree has one checked out.
 */
export type StackWithTicket = KeyedStack & {
  /** The key's Jira ticket, when the key is an issue key and the Jira site setting names a site; null otherwise. */
  ticketUrl?: string | null
  /** Who wrote it, as the list counts it; null when your email can't be told, absent before it's read. */
  authors?: StackAuthors | null
  /** The repo it was read in, by Orca's project name. */
  repo: string
  /** Every local repo with the key's branches, the one read included. */
  repos: string[]
}

/** What the panel shows: the stack of the focused workspace, or why there isn't one. */
export type StackView =
  | Exclude<StackResult, { kind: 'stack' }>
  | StackWithTicket
  | NoWorkspace
  /** A key opened from the list that no local repo has branches for any more. */
  | { kind: 'gone'; key: string }

/** One stack in the list: a key with a local branch or an Orca workspace, in any of Orca's repos. */
export type StackSummary = {
  key: string
  /** The repos with its branches, by name. */
  repos: string[]
  /** Its branches across those repos, local or on origin, lowest first. */
  branches: string[]
  /** Orca workspaces on one of its branches. */
  workspaces: number
  /** The focused workspace is on one of its branches. */
  focused: boolean
  /** The newest commit on its local branches (ms), or null with none. */
  lastCommitAt: number | null
  /** Who wrote it; null when your `user.email` matches no commit in its repos, so it can't be told. */
  authors: StackAuthors | null
  /** Each repo's part, in the order of `repos`. */
  perRepo: RepoSummary[]
}

/**
 * One repo's part of a listed stack: its branches, local or on origin; local ones origin has no copy of,
 * leaving out those already merged into the default branch; and Orca workspaces on one of them.
 */
export type RepoSummary = { repo: string; branches: number; unpushed: number; workspaces: number }

/**
 * A stack's commits not on the default branch, by author: yours (by `user.email`) and everyone else's,
 * most first. A stack with none left (merged with merge commits) is counted by its branch tips instead.
 */
export type StackAuthors = { mine: number; others: { name: string; commits: number }[] }

/** PRs counted by state. `host` is the first PR's, for the words. */
export type PrCounts = { kind: 'ok'; open: number; merged: number; declined: number; none: number; host?: HostName }
/** Why PRs couldn't be read; `reason` and `host` when it's one the person can fix (connect Bitbucket, install gh). */
export type PrsUnread = {
  kind: 'unavailable'
  message: string
  reason?: Extract<StackPrs, { kind: 'unavailable' }>['reason']
  host?: HostName
}
/** One repo's part of a stack's PRs. */
export type RepoStatus = { repo: string } & (PrCounts | PrsUnread)

/**
 * Where a stack's PRs stand across its repos: the totals, or the first repo's reason when any couldn't
 * be read (a stack whose repos are on different hosts reads in the first one's words); and each repo's.
 */
export type StackStatus = (PrCounts | PrsUnread) & { repos: RepoStatus[] }

/**
 * A way to carry on when origin and the stack disagree: keep or undo a PR merged into its parent
 * branch, fold one whose merge the parent lost back in, or take origin's copy of a branch origin is
 * only ahead of.
 */
export type Fix = 'keep-merge' | 'undo-merge' | 'fold-merge' | 'take-origin'

export type RetargetResult = { ok: true; id: number; destination: string } | { ok: false; message: string }

/** The stack's PRs, or why they can't be shown. */
export type PrsView = StackPrs | NoWorkspace

/**
 * Whether Bitbucket is connected, checked with Bitbucket: saved and working, saved but refused, saved but
 * Bitbucket couldn't be asked, nothing saved, or no key store to save in. Never any part of the token.
 */
export type BitbucketStatus =
  | { state: 'connected'; email: string }
  | { state: 'rejected' | 'unchecked'; email: string; message: string }
  | { state: 'signed-out' }
  | { state: 'no-key-store' }

/** What closing out the focused stack would do, or why there's nothing to close out. */
export type CloseOutView = CloseOutPlan | { kind: 'no-stack' } | { kind: 'not-yours'; message: string }

/** One step of the close-out check, as the panel lists it: waiting, running, done, or failed with why. */
export type CheckStep = { id: string; label: string; state: 'waiting' | 'running' | 'done' | 'failed'; message?: string }

/**
 * The close-out check: the plan, and each step taken to get it (fetching every repo first). `cli` is the
 * orcaCli setting: off, nothing is marked Completed or removed, since only Orca's CLI can do either.
 */
export type CloseOutCheck = { view: CloseOutView; steps: CheckStep[]; cli: boolean }

/**
 * One copy of a branch to delete, as the review showed it; `optIn` when its PR was declined and the
 * person ticked it; `anyway` when it's a local copy kept for commits the PR didn't merge and the person
 * confirmed Delete anyway.
 */
export type DeleteCopy = {
  key: string
  repo: string
  branch: string
  side: 'local' | 'origin'
  tip: string
  optIn: boolean
  anyway?: boolean
  /** Forget's delete: re-checked against Forget's plan, local copies only. */
  mode?: 'forget'
}

/**
 * Every request but `stack.get` names the stack by its key, and per-repo ones may name the repo: the worker
 * finds the repo with that key's branches (the named one, else the focused one) and checks the request
 * against git, not against the focused branch.
 */
type Keyed = {
  key: string
  /** The repo to act in, by Orca's project name; the focused folder's when it has the key, else the first. Cross-repo requests ignore it. */
  repo?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads a stack from git: the key's, or without one the focused workspace's. Never fetches or changes anything. */
    'stack.get': { input: Partial<Keyed>; output: StackView }
    /**
     * A mark that changes when git does in a workspace whose stack was read, or null when it can't be told yet (see
     * gitMark). Orca has no event for a branch switched in a terminal, so the web panel compares marks.
     */
    'git.mark': { input: { workspaceId: string }; output: string | null }
    /**
     * Every stack with a local branch or an Orca workspace, across Orca's local git repos, with who wrote
     * it; `unmatched` names the repos where `user.email` matches no commit,
     * `noBase` the ones with no base branch. Git only, no network.
     */
    'stacks.list': { output: { stacks: StackSummary[]; unmatched: string[]; noBase?: string[] } }
    /** A stack's PRs across every repo with its key, counted by state. Reads each repo's PR host. */
    'stacks.status': { input: Keyed; output: StackStatus }
    /** Reads the PRs of the focused workspace's `<key>_n` branches from its PR host. Read-only. */
    'prs.get': { input: Keyed; output: PrsView }
    /** What closing out the focused stack would do, in every repo with its key. Read-only; never fetches. */
    'closeout.plan': { input: Keyed; output: CloseOutView }
    /** Fetches every repo with the stack's key (`fetch --prune`; no branch changes), then plans. */
    'closeout.check': { input: Keyed & { mode?: 'forget' }; output: CloseOutCheck }
    /** Answers after `ms` (capped at 5 s): the panel's pause, since its own timers run late. */
    'pace.wait': { input: { ms: number }; output: null }
    /** Marks one workspace on the focused stack's key Completed on Orca's board, through the orca CLI. Refuses a stack that isn't yours. */
    'closeout.complete': { input: Keyed & { path: string }; output: CliResult }
    /**
     * Moves one checkout off its stack branch so it can be deleted: the main folder switches to the
     * default branch; a workspace is detached at origin's, or with `remove` removed through the orca CLI
     * after its archive script. Re-checks first; refuses one that isn't clean, and a stack that isn't
     * `mode`'s to run on: yours for Close out, someone else's for Forget.
     */
    'closeout.release': { input: Keyed & { repo: string; path: string; how: 'detach' | 'remove'; mode?: 'forget' }; output: CliResult }
    /** Deletes one copy of a branch, after re-checking it as Close out would; returns how to restore it. */
    'closeout.delete': { input: DeleteCopy; output: DeleteResult }
    /** Re-chains each branch onto the one below (git only; nothing is pushed), where one of them is checked out, or else in a folder of its own (aside.ts). */
    'stack.restack': { input: Keyed; output: RestackResult }
    /**
     * Pushes the branches whose local tip differs from origin, each with a lease. Unless `anyway`, it
     * fetches first and pushes nothing when the default branch moved past the stack's base. Unless
     * `overwrite`, it pushes nothing when that would drop commits only origin has.
     */
    'stack.push': { input: Keyed & { anyway: boolean; overwrite?: boolean }; output: PushResult }
    /** Fetches, then applies `fix` to `branch` (see Fix). Never touches the default branch. */
    'stack.fix': { input: Keyed & { branch: string; fix: Fix }; output: FixResult }
    /** `git fetch --prune origin` in the stack's repo, or without a key the focused folder's (a first look, before its stack is read); changes no branch. */
    'stack.fetch': { input: Partial<Keyed>; output: { ok: true } | { ok: false; message: string } }
    /** Fetches, drops branches already in the default branch, lands the rest on it. Nothing is pushed. */
    'stack.update': { input: Keyed; output: RestackResult }
    /** Shows and focuses the terminal Claude Code runs in. */
    'agent.focus': { input: { terminalId: string }; output: { focused: boolean } }
    /** Points `branch`'s open PR at its parent (worked out from git). */
    'pr.retarget': { input: Keyed & { branch: string }; output: RetargetResult }
    /** Closes the agent's terminal, ending its session; false when it was already gone. */
    /** With the stack's `key`, its folder goes too, if it had one of its own. */
    'agent.close': { input: { terminalId: string; key?: string; repo?: string }; output: { closed: boolean } }
    /** Undoes what it left halfway in a folder of its own, and removes that. A `message` says why it couldn't. */
    'agent.giveUp': { input: Keyed; output: { message: string | null } }
    /** Whether the agent's terminal still exists in the workspace it was started in (without `workspaceId`, the one the stack's rebases run in, which can't be told halfway through one), with Orca's state for it when Orca has one. */
    'agent.alive': { input: Keyed & { terminalId: string; workspaceId?: string }; output: { alive: boolean; state?: 'working' | 'blocked' | 'waiting' | 'done' } }
    /**
     * Starts Claude Code on a conflict the person agreed to hand it: redoes `action` (Restack or Update),
     * which reproduces the conflict from git, and hands that to Claude Code.
     */
    'agent.resolve': { input: Keyed & { action: 'restack' | 'update' }; output: RestackResult }
    /** Whether the worktree the stack's rebases run in, or Claude Code's own for it, has no rebase in progress and nothing uncommitted. */
    'repo.clean': { input: Keyed; output: { clean: boolean } }
    /**
     * Checks an Atlassian email and Bitbucket API token with Bitbucket, and only if it takes them saves
     * them in the plugin's secrets. The token never comes back to the panel.
     */
    'bitbucket.connect': { input: { email: string; token: string }; output: { ok: true } | { ok: false; message: string } }
    /** Removes the saved Bitbucket credentials. */
    'bitbucket.disconnect': { output: { ok: true } }
    /** Whether Bitbucket is connected, checked with Bitbucket (`GET /2.0/user`). */
    'bitbucket.status': { output: BitbucketStatus }
  }
  interface PluginPanelEvents {
    /** One branch's step while Restack or Push runs. */
    'stack.progress': ProgressEvent
    /** One step of the close-out check as it changes. */
    'closeout.progress': CheckStep
  }
}
