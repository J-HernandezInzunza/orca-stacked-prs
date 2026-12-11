// Close out's view: the check, then the review of what each step will do, then the run. The panel's
// state and actions drive it; this file only draws.

import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Row,
  Spinner,
  Stack,
  Text,
  type OrcaNode
} from 'orca'
import type { BranchPlan, CloseOutPlan } from './closeout'
import { DECLINED_WORD } from './pr-host'
import {
  branchRow,
  anyway,
  closedOutCompletely,
  copyKey,
  doneSummary,
  optKey,
  releaseKey,
  releaseName,
  releaseRow,
  removes,
  stepCount,
  stepFolded,
  stepResult,
  summary,
  workspaceRow,
  type CloseOutRun,
  type RowMark,
  type RowView,
  type StepNumber
} from './closeout-view'
import type { CheckStep, CloseOutCheck } from './protocol'

/**
 * Close out, while it's open: it replaces the stack view until Back. `checking` while the check's list
 * plays; `stepsOpen` holds the steps the person opened or folded;
 * `remove` when they ticked removing workspaces instead of detaching them.
 */
/** Close out, or with `forget` Forget, which shares its check, review and run. */
export type CloseOutState = { forget?: boolean } & (
  | { phase: 'checking'; steps: CheckStep[] }
  | {
      phase: 'ready'
      check: CloseOutCheck
      run: CloseOutRun | null
      optIn: Record<string, boolean>
      remove: boolean
      stepsOpen: Partial<Record<StepNumber, boolean>>
      /** The branch (`optKey`) whose Delete anyway is waiting for a confirm. */
      confirming?: string
    }
  | { phase: 'failed'; message: string }
)

/** Ways out of Close out, and the ways to run it. */
export type CloseOutActions = {
  onBack?: () => unknown
  onShowList?: () => unknown
  onRetry?: () => unknown
  onRun?: () => unknown
  onRetryRun?: () => unknown
  onOptIn?: (key: string, on: boolean) => unknown
  onRemove?: (on: boolean) => unknown
  onStepOpen?: (step: StepNumber, open: boolean) => unknown
  /** Asks to confirm Delete anyway for a branch (`optKey`), or cancels with null. */
  onConfirmAnyway?: (key: string | null) => unknown
  /** Deletes a branch's kept local copy anyway, once confirmed. */
  onDeleteAnyway?: (b: BranchPlan) => unknown
}

/**
 * Close out in place of the stack: a check first, then the review of what each step will do. For
 * Forget (`state.forget`), the same, taking a stack that isn't yours off this machine.
 */
export function CloseOutView({ state, stackKey, ...actions }: { state: CloseOutState; stackKey: string | null } & CloseOutActions) {
  const forget = !!state.forget
  const running = state.phase === 'ready' && state.run?.status === 'running'
  const busy = state.phase === 'checking' || running
  const back = backTo(state, actions)
  return (
    <Stack gap="md">
      <Row>
        <Button size="sm" variant="ghost" disabled={busy} onPress={back.onPress}>
          {`← ${back.label}`}
        </Button>
      </Row>
      <Heading>
        {forget ? 'Forget' : 'Close out'}
        {stackKey && (
          <Text tone="accent" weight="regular">
            {` ${stackKey}`}
          </Text>
        )}
      </Heading>
      {state.phase === 'checking' && (
        <Callout title="Checking before anything changes…">
          {state.steps.length ? <CheckList steps={state.steps} /> : <Spinner label="Finding the stack" />}
        </Callout>
      )}
      {state.phase === 'failed' && (
        <Callout tone="danger" title="Couldn't check">
          <Stack gap="xs">
            <Text size="sm">{state.message}</Text>
            <Row>
              <Button size="sm" variant="outline" onPress={actions.onRetry}>
                Check again
              </Button>
            </Row>
          </Stack>
        </Callout>
      )}
      {state.phase === 'ready' && <CloseOutReview state={state} {...actions} />}
    </Stack>
  )
}

type Back = { label: string; onPress?: () => unknown }

/** Once Close out has left nothing of the stack, there's no stack to go back to: Back goes to the list. */
function backTo(state: CloseOutState, actions: CloseOutActions): Back {
  if (state.phase === 'ready' && state.check.view.kind === 'plan') {
    const nothingLeft = closedOutCompletely(state.check.view, state.run, state.optIn)
    if (nothingLeft) return { label: 'All stacks', onPress: actions.onShowList }
  }
  return { label: 'Back to stack', onPress: actions.onBack }
}

type Plan = Extract<CloseOutPlan, { kind: 'plan' }>
type Ready = Extract<CloseOutState, { phase: 'ready' }>

function CloseOutReview({ state, ...actions }: { state: Ready } & CloseOutActions) {
  const { check, run, optIn, remove, stepsOpen } = state
  const { view, steps } = check
  const failedSteps = steps.filter((s) => s.state === 'failed')
  const finished = run?.status === 'done'
  return (
    <Stack gap="md">
      {failedSteps.length > 0 && (
        <Callout tone="warning" title={failedSteps.length === 1 ? 'A check failed' : `${failedSteps.length} checks failed`}>
          <CheckList steps={steps} />
        </Callout>
      )}
      {view.kind === 'no-stack' && <EmptyState icon="branch" title="No stack here" description="No local repo has this stack's branches any more." />}
      {view.kind === 'not-yours' && <EmptyState icon="branch" title="Not offered for this stack" description={view.message} />}
      {view.kind === 'not-offered' && <NotOffered view={view} />}
      {view.kind === 'plan' && <RunResult plan={view} run={run} optIn={optIn} remove={remove} cli={check.cli} />}
      {/* Once it's done there's nothing left to run or recheck: the top Back is the only way out. */}
      {view.kind === 'plan' && !finished && (
        <RunCard
          plan={view}
          run={run}
          optIn={optIn}
          remove={remove}
          cli={check.cli}
          onRemove={actions.onRemove}
          onRun={actions.onRun}
          onRetryRun={actions.onRetryRun}
        />
      )}
      {view.kind === 'plan' && (
        <CloseOutPlanView
          plan={view}
          run={run}
          optIn={optIn}
          remove={remove}
          cli={check.cli}
          stepsOpen={stepsOpen}
          onOptIn={actions.onOptIn}
          onStepOpen={actions.onStepOpen}
          confirming={state.confirming}
          onConfirmAnyway={actions.onConfirmAnyway}
          onDeleteAnyway={actions.onDeleteAnyway}
        />
      )}
    </Stack>
  )
}

/**
 * What Close out will do, the one choice it asks, and the button that runs it, above the steps.
 * The choice is settled once the run starts, and open again if it stops.
 */
function RunCard({
  plan,
  run,
  optIn,
  remove,
  cli,
  onRemove,
  onRun,
  onRetryRun
}: {
  plan: Plan
  run: CloseOutRun | null
  optIn: Record<string, boolean>
  remove: boolean
  cli: boolean
} & Pick<CloseOutActions, 'onRemove' | 'onRun' | 'onRetryRun'>) {
  const line = summary(plan, optIn, remove)
  const running = run?.status === 'running'
  const stopped = run?.status === 'stopped'
  const hasWorkspaces = plan.releases.some((r) => removes(r, true))
  const removable = cli && hasWorkspaces
  const forget = plan.mode === 'forget'
  return (
    <Card>
      <Stack gap="sm">
        <Text size="sm" tone={line.tone}>
          {line.text}
        </Text>
        {removable && (
          <Checkbox
            label="Remove these workspaces"
            description={`Step ${forget ? 1 : 2} removes the stack's workspaces instead of detaching them. Orca runs the repo's archive script, stops their terminals, then deletes each folder, ignored files like .env and node_modules included. A failing script stops ${forget ? 'Forget' : 'Close out'} there.`}
            checked={remove}
            disabled={(!!run && !stopped) || !onRemove}
            onChange={(on) => onRemove?.(on)}
          />
        )}
        {!cli && hasWorkspaces && (
          <Text size="xs" muted>
            {forget ? CLI_OFF_FORGET : CLI_OFF}
          </Text>
        )}
        <Box columns={1}>
          <Button
            variant="solid"
            tone={forget ? 'danger' : 'accent'}
            icon={forget ? 'delete' : 'check'}
            disabled={running || !onRun}
            onPress={stopped ? onRetryRun : onRun}
          >
            {runLabel(running, stopped, forget)}
          </Button>
        </Box>
      </Stack>
    </Card>
  )
}

function runLabel(running: boolean, stopped: boolean, forget: boolean): string {
  if (running) return forget ? 'Forgetting…' : 'Closing out…'
  if (stopped) return 'Check again and retry'
  return forget ? 'Forget' : 'Close out'
}

/** The check's steps in order, each with the same ring as a row: waiting, spinning, ✓, or ! with why. Connect and Disconnect use it too. */
export function CheckList({ steps }: { steps: CheckStep[] }) {
  return (
    <Stack gap="xs">
      {steps.map((step) => (
        <Stack key={`step:${step.id}`} gap="none">
          <Row gap="xs" align="center">
            <RowMarkView mark={step.state} />
            <Text size="sm" muted={step.state === 'waiting'}>
              {step.label}
            </Text>
          </Row>
          {step.message && (
            <Text size="xs" tone="danger">
              {step.message}
            </Text>
          )}
        </Stack>
      ))}
    </Stack>
  )
}

/** How the run ended: everything done, or where it stopped. Either way, how to restore what was deleted. */
function RunResult({ plan, run, optIn, remove, cli }: { plan: Plan; run: CloseOutRun | null; optIn: Record<string, boolean>; remove: boolean; cli: boolean }) {
  if (!run || run.status === 'running') return null
  if (run.status === 'done') {
    return (
      <Stack gap="sm">
        <Callout tone="success" title={plan.mode === 'forget' ? `${plan.key} forgotten on this machine` : `${plan.key} closed out`}>
          <Text size="sm">{doneSummary(plan, run, optIn)}</Text>
        </Callout>
        <RestoreCommands restores={run.restores} />
      </Stack>
    )
  }

  let title = 'Stopped'
  let text = ''
  for (const w of plan.workspaces) {
    const row = run.workspaces[w.path]
    if (typeof row !== 'object') continue
    title = 'Stopped on step 1'
    text = `${w.branch} couldn't be marked Completed: ${sentence(row.failed)}`
  }
  for (const r of plan.releases) {
    const row = run.releases[releaseKey(r)]
    if (typeof row !== 'object') continue
    title = `Stopped on step ${shownStep(plan, cli, 2)}`
    text = removes(r, remove) ? `${r.path} wasn't removed: ${sentence(row.failed)}` : `${r.path} couldn't be moved off ${r.branch}: ${sentence(row.failed)}`
  }
  for (const b of plan.branches) {
    for (const side of ['local', 'origin'] as const) {
      const row = run.copies[copyKey(b, side)]
      if (typeof row !== 'object') continue
      title = `Stopped on step ${shownStep(plan, cli, 3)}`
      text = `${b.branch} (${side}) wasn't deleted: ${sentence(row.failed)}`
    }
  }
  return (
    <Stack gap="sm">
      <Callout tone="danger" title={title}>
        <Text size="sm">{`${text} Everything before it is done. Retry checks again first, then carries on.`}</Text>
      </Callout>
      <RestoreCommands restores={run.restores} />
    </Stack>
  )
}

const sentence = (text: string) => text.replace(/\.?$/, '.')

/** The commands that put back each deleted copy, per repo, to run in that repo's folder. */
function RestoreCommands({ restores }: { restores: CloseOutRun['restores'] }) {
  if (!restores.length) return null
  const repos = [...new Set(restores.map((r) => r.repo))]
  return (
    <Collapsible title="Restore commands" description="Each puts back a branch this deleted. Run them in that repo's folder.">
      <Stack gap="sm">
        {repos.map((repo) => (
          <CodeView
            key={`restore:${repo}`}
            label={repo}
            language="shell"
            code={restores.filter((r) => r.repo === repo).map((r) => r.command).join('\n')}
          />
        ))}
      </Stack>
    </Collapsible>
  )
}

function NotOffered({ view }: { view: Extract<CloseOutPlan, { kind: 'not-offered' }> }) {
  const text =
    view.reason === 'prs-unavailable'
      ? `Couldn't read PRs in ${view.repos.join(', ')}. Close out needs them to tell what merged.`
      : `Still open, or with no PR: ${view.branches.join(', ')}. Close out waits until every PR is merged or ${view.host ? DECLINED_WORD[view.host] : 'declined'}.`
  return (
    <Callout tone="warning" title="Can't close out yet">
      <Text size="sm">{text}</Text>
    </Callout>
  )
}

/** Step 2's description while workspaces are removed rather than detached. */
/**
 * Step 1 marks workspaces Completed. Forget never does (the stack is its owner's), and without the orcaCli
 * setting Close out can't, so then the steps count from the move.
 */
const marksCompleted = (plan: Plan, cli: boolean) => plan.mode !== 'forget' && cli
const shownStep = (plan: Plan, cli: boolean, number: StepNumber) => (marksCompleted(plan, cli) ? number : number - 1)

const CLI_OFF = "Marking workspaces Completed and removing them is off: only Orca's CLI can, outside its plugin API. Turn it on in Settings, under Stacked PRs."
const CLI_OFF_FORGET = "Removing workspaces is off, so they're moved off their branches instead: only Orca's CLI can remove one, outside its plugin API. Turn it on in Settings, under Stacked PRs."

const REMOVE_DESCRIPTION =
  "Git can't delete a checked-out branch. The main folder switches to the default branch; each workspace is removed after the repo's archive script runs. One with uncommitted changes stays."

type StepText = { title: string; description: string; finished: string; empty: string }

/** Each step's title, what it does, the word for a finished row, and what it says with no rows. */
const STEP_TEXT: Record<StepNumber, StepText> = {
  1: {
    title: 'Mark workspaces Completed',
    description: "Moves them to Completed on Orca's board. Nothing is deleted.",
    finished: 'done',
    empty: 'No workspaces on these branches.'
  },
  2: {
    title: 'Move checkouts off their branches',
    description:
      "Git can't delete a checked-out branch. The main folder switches to the default branch; a workspace is detached at origin's. One with uncommitted changes stays.",
    finished: 'moved',
    empty: 'None of these branches is checked out.'
  },
  3: {
    title: 'Clean up branches',
    description: 'Merged branches only. Each delete prints a restore command.',
    finished: 'deleted',
    empty: 'No branches to clean up.'
  }
}

/** Forget's last step: local copies only. */
const FORGET_BRANCHES: StepText = {
  title: 'Delete local branches',
  description: "Origin and its PRs aren't touched. Each delete prints a restore command.",
  finished: 'deleted',
  empty: 'No local branches to delete.'
}

function CloseOutPlanView({
  plan,
  run,
  optIn,
  remove,
  cli,
  stepsOpen,
  onOptIn,
  onStepOpen,
  confirming,
  onConfirmAnyway,
  onDeleteAnyway
}: {
  plan: Plan
  run: CloseOutRun | null
  optIn: Record<string, boolean>
  remove: boolean
  cli: boolean
  stepsOpen: Partial<Record<StepNumber, boolean>>
  onOptIn?: (key: string, on: boolean) => unknown
  onStepOpen?: (step: StepNumber, open: boolean) => unknown
  confirming?: string
  onConfirmAnyway?: (key: string | null) => unknown
  onDeleteAnyway?: (b: BranchPlan) => unknown
}) {
  const repos = [...new Set(plan.branches.map((b) => b.repo))]
  const workspaces = plan.workspaces.map((w) => ({ w, row: workspaceRow(w, run?.workspaces[w.path]) }))
  const releases = plan.releases.map((r) => ({ r, row: releaseRow(r, run?.releases[releaseKey(r)], remove) }))
  const branches = plan.branches.map((b) => ({
    b,
    row: branchRow(b, { local: run?.copies[copyKey(b, 'local')], origin: run?.copies[copyKey(b, 'origin')] }, !!optIn[optKey(b)])
  }))
  const forget = plan.mode === 'forget'
  const step = (number: StepNumber, rows: RowView[]) => ({
    number,
    shown: shownStep(plan, cli, number),
    text: forget && number === 3 ? FORGET_BRANCHES : STEP_TEXT[number],
    rows,
    run,
    opened: stepsOpen[number],
    onStepOpen
  })
  const step2 = { ...step(2, releases.map((x) => x.row)), description: remove ? REMOVE_DESCRIPTION : undefined }
  return (
    <Stack gap="md">
      {marksCompleted(plan, cli) && (
        <CloseOutStep {...step(1, workspaces.map((x) => x.row))}>
          {workspaces.map(({ w, row }) => progressRow(`ws:${w.id}`, w.branch, row))}
        </CloseOutStep>
      )}
      <CloseOutStep {...step2}>
        {releases.map(({ r, row }) => progressRow(`release:${releaseKey(r)}`, releaseName(r), row))}
      </CloseOutStep>
      <CloseOutStep {...step(3, branches.map((x) => x.row))}>
        {repos.map((repo) => (
          <Stack key={`repo:${repo}`} gap="xs">
            <Text size="xs" muted>
              {repo}
            </Text>
            {branches
              .filter(({ b }) => b.repo === repo)
              .map(({ b, row }) => (
                <Stack key={`branch:${repo}:${b.branch}`} gap="xs">
                  {progressRow(`branch:${repo}:${b.branch}`, b.branch, row)}
                  {(b.local.action === 'opt-in' || b.origin.action === 'opt-in') && (
                    <Checkbox
                      label="Delete anyway"
                      description="Its work isn't merged anywhere. Each delete prints a restore command, but git drops unreachable commits after about two weeks."
                      checked={!!optIn[optKey(b)]}
                      disabled={!!run || !onOptIn}
                      onChange={(on) => onOptIn?.(optKey(b), on)}
                    />
                  )}
                  <DeleteAnyway
                    b={b}
                    run={run}
                    confirming={confirming === optKey(b)}
                    onConfirm={onConfirmAnyway}
                    onDelete={onDeleteAnyway}
                  />
                </Stack>
              ))}
          </Stack>
        ))}
      </CloseOutStep>
    </Stack>
  )
}

/**
 * Delete anyway for a local copy Close out kept for commits the PR didn't merge, once the run is done:
 * the tooltip says what's at stake, and it asks once more before deleting.
 */
function DeleteAnyway({
  b,
  run,
  confirming,
  onConfirm,
  onDelete
}: {
  b: BranchPlan
  run: CloseOutRun | null
  confirming: boolean
  onConfirm?: (key: string | null) => unknown
  onDelete?: (b: BranchPlan) => unknown
}) {
  const tooltip = anyway(b, run)
  if (!tooltip || !onConfirm || !onDelete) return null
  const deleting = run?.copies[copyKey(b, 'local')] === 'running'
  if (!confirming) {
    return (
      <Row>
        <Button size="xs" variant="outline" tone="warning" icon="delete" tooltip={tooltip} onPress={() => onConfirm(optKey(b))}>
          Delete anyway
        </Button>
      </Row>
    )
  }
  const commits = b.local.action === 'keep' && b.local.reason === 'not-in-pr' && b.local.commits !== undefined ? b.local.commits : null
  const label = commits === null ? `Delete ${b.branch} and its commits` : `Delete ${b.branch} and its ${commits} ${commits === 1 ? 'commit' : 'commits'}`
  return (
    <Row>
      <Button size="xs" tone="danger" icon="delete" tooltip={tooltip} disabled={deleting} onPress={() => onDelete(b)}>
        {label}
      </Button>
      <Button size="xs" variant="ghost" disabled={deleting} onPress={() => onConfirm(null)}>
        Cancel
      </Button>
    </Row>
  )
}

/**
 * A step of Close out. Open, it shows what it does and its rows, and while it runs how many are done.
 * Folded, it's one line: its ring, its title and what it did. A step with nothing to do starts folded,
 * one that finished folds once the run moves past it, and the toggle opens or folds it again.
 */
function CloseOutStep({
  number,
  rows,
  run,
  opened,
  onStepOpen,
  description,
  shown = number,
  text = STEP_TEXT[number],
  children
}: {
  number: StepNumber
  /** The number the step shows, when steps before it are left out. */
  shown?: number
  text?: StepText
  rows: RowView[]
  run: CloseOutRun | null
  opened: boolean | undefined
  onStepOpen?: (step: StepNumber, open: boolean) => unknown
  description?: string
  children: OrcaNode
}) {
  const { done, total } = stepCount(rows)
  const foldedByRun = !!run?.folded.includes(number)
  const folded = stepFolded(rows, foldedByRun, opened)
  const foldable = stepFolded(rows, foldedByRun, undefined)
  const mark = stepMark(rows, run !== null)
  const counting = run !== null && total > 0 && !folded
  return (
    <Box border radius="md" padding="sm">
      <Stack gap="sm">
        <Row gap="xs" align="center" justify="between">
          <Row gap="xs" align="center">
            {mark ? <RowMarkView mark={mark} /> : <Badge tone="neutral">{String(shown)}</Badge>}
            <Text weight="semibold">{text.title}</Text>
            {folded && (
              <Text size="xs" muted>
                {`· ${stepResult(rows, text.finished)}`}
              </Text>
            )}
          </Row>
          <Row gap="xs" align="center">
            {counting && (
              <Text size="xs" muted>
                {`${done} of ${total} ${text.finished}`}
              </Text>
            )}
            {foldable && (
              <IconButton
                icon={folded ? 'expand' : 'collapse'}
                label={folded ? `Show ${text.title}` : `Fold ${text.title}`}
                onPress={() => onStepOpen?.(number, folded)}
              />
            )}
          </Row>
        </Row>
        {!folded && (
          <Text size="xs" muted>
            {description ?? text.description}
          </Text>
        )}
        {!folded && rows.length === 0 && (
          <Text size="sm" muted>
            {text.empty}
          </Text>
        )}
        {!folded && children}
      </Stack>
    </Box>
  )
}

/** A step's ring: ! when a row failed, – with nothing to do, ✓ once every row that acts is done; else its number. */
function stepMark(rows: RowView[], running: boolean): RowMark | null {
  const { done, total } = stepCount(rows)
  if (rows.some((r) => r.mark === 'failed')) return 'failed'
  if (total === 0) return 'skipped'
  if (running && done === total) return 'done'
  return null
}

const MARK_TONE: Partial<Record<RowMark, 'success' | 'danger' | 'warning'>> = { done: 'success', failed: 'danger', kept: 'warning' }
const MARK_TEXT: Partial<Record<RowMark, string>> = { done: '✓', failed: '!', kept: '–', skipped: '–' }

/** A row's ring: empty while waiting, Orca's spinner while running, ✓, ! or – once it's settled. */
function RowMarkView({ mark }: { mark: RowMark }) {
  if (mark === 'running') {
    return (
      <Box width={18} height={18} align="center" justify="center" shrink={false}>
        <Spinner label="Running" labelHidden />
      </Box>
    )
  }
  const tone = MARK_TONE[mark]
  return (
    <Box width={18} height={18} radius="full" border={tone ?? true} background={tone ?? 'none'} align="center" justify="center" shrink={false}>
      {MARK_TEXT[mark] && (
        <Text size="xs" tone={tone} muted={!tone} weight="semibold">
          {MARK_TEXT[mark]}
        </Text>
      )}
    </Box>
  )
}

/**
 * One row: its ring, its name, the line under it, and why when something stays or failed. The running
 * row sits on a muted ground. The padding is the same in every state, so nothing moves as it runs. A
 * function, not a component, so its key (`row:<id>`) is the row's own.
 */
function progressRow(id: string, name: string, row: RowView) {
  const noteTone = row.mark === 'failed' ? 'danger' : row.mark === 'kept' ? 'warning' : undefined
  return (
    <Box
      key={`row:${id}`}
      direction="row"
      gap="xs"
      align="start"
      paddingX="xs"
      paddingY="xs"
      radius="sm"
      background={row.mark === 'running' ? 'muted' : 'none'}
    >
      <RowMarkView mark={row.mark} />
      <Stack gap="none">
        <Text size="sm">{name}</Text>
        <Text size="xs" muted>
          {row.detail}
        </Text>
        {row.note && (
          <Text size="xs" tone={noteTone} muted={!noteTone}>
            {row.note}
          </Text>
        )}
      </Stack>
    </Box>
  )
}
