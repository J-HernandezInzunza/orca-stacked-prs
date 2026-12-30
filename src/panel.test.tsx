// The panel against a stand-in worker: what it draws for each kind of answer.
import type { JsonValue } from 'orca'
import { assert, mockHost, mount, test } from 'orca/testing'
import type { PrInfo } from './pr-host'
import type { DeleteResult } from './cleanup'
import type { CliResult } from './orca-cli'
import type { ReleasePlan } from './closeout'
import type { BitbucketStatus, CheckStep, CloseOutCheck, DeleteCopy, PrsView, StackAuthors, StackStatus, StackSummary, StackView } from './protocol'
import type { FixResult, RestackResult } from './restack'
import type { StackEntry } from './stack'
import * as panel from './panel'

// Close out paces its check and run so each step visibly runs; most tests don't wait for that.
Object.assign(panel.timing, { checkSpinMs: 0, checkGapMs: 0, checkHoldMs: 0, rowSpinMs: 0, foldDelayMs: 0, connectSpinMs: 0, connectHoldMs: 0 })

const entry = (position: number, overrides: Partial<StackEntry> = {}): StackEntry => ({
  branch: `PROJ-1_${position}`,
  position,
  parent: position === 1 ? 'develop' : `PROJ-1_${position - 1}`,
  parentReason: position === 1 ? 'default' : 'previous',
  local: true,
  onOrigin: true,
  ahead: 1,
  behind: 0,
  worktree: null,
  needsPush: false,
  originOnly: [],
  mergedInto: null,
  inDefault: false,
  merged: false,
  ...overrides
})
const stack = (entries: StackEntry[]): StackView => ({
  kind: 'stack',
  key: 'PROJ-1',
  current: 'PROJ-1_2',
  defaultBranch: 'develop',
  fetchedAt: null,
  repo: 'back',
  repos: ['back'],
  entries
})

const prInfo = (id: number, destination: string, overrides: Partial<PrInfo> = {}): PrInfo => ({
  id,
  url: `https://bitbucket.org/ws/repo/pull-requests/${id}`,
  title: `PR ${id}`,
  state: 'OPEN',
  draft: false,
  sourceCommit: null,
  host: 'Bitbucket',
  destination,
  ...overrides
})
const noPrs: PrsView = { kind: 'ok', byBranch: {} }
const viewProps = {
  current: null as StackView | null,
  prs: noPrs as PrsView | null,
  loading: false,
  busy: null as 'restack' | 'push' | 'update' | null,
  outcome: null as panel.Outcome | null,
  onRefresh: () => {},
  onRestack: () => {},
  onPush: () => {},
  onUpdate: () => {}
}

type View = Awaited<ReturnType<typeof mount>>
type Node = { label: string; description: string; border: unknown; current: boolean }
/** The stack's cards (`card:<branch>`) in drawn order. */
function nodes(view: View): Node[] {
  // A card with a box inside isn't listed itself, but every element in it carries its key in its path.
  const keys = [...new Set(view.findAll({}).flatMap((e) => /card:[^/]+/.exec(e.path)?.[0] ?? []))]
  return keys
    .map((testId) => view.find({ testId })!)
    .map((card) => {
      const key = card.key!.slice('card:'.length)
      const label = key.replace(/^default:/, '')
      return {
        label,
        description: card.text,
        border: card.props.border,
        current: card.props.background === 'muted'
      }
    })
}
const node = (view: View, label: string) => nodes(view).find((n) => n.label === label)
/** Whether `a` is drawn above `b`: their paths compared step by step, by position among siblings. */
function drawnAbove(a: { path: string } | null | undefined, b: { path: string } | null | undefined): boolean {
  const [pa, pb] = [a?.path.split('/') ?? [], b?.path.split('/') ?? []]
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue
    const [na, nb] = [/^\\?#(\d+)$/.exec(pa[i]), /^\\?#(\d+)$/.exec(pb[i])]
    return !!na && !!nb && Number(na[1]) < Number(nb[1])
  }
  return false
}

async function show(answer: StackView, prs: PrsView = noPrs) {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: { 'stack.get': () => answer, 'prs.get': () => prs }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  return view
}

test('lists the stack top first, down to the default branch, as equal cards joined by connectors', async () => {
  const view = await show(stack([entry(1), entry(2, { behind: 2 }), entry(3)]))
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /^Stacked PRs/)
  const key = view.find({ type: 'Text', text: 'PROJ-1' })
  assert.ok(key?.path.startsWith(view.find({ type: 'Heading' })!.path), 'the key sits in the heading, on its baseline')
  assert.equal(key?.props.tone, 'accent')
  assert.deepEqual(
    nodes(view).map((n) => n.label),
    ['PROJ-1_3', 'PROJ-1_2', 'PROJ-1_1', 'develop']
  )
  assert.ok(!view.findAll({ type: 'Box' }).some((b) => b.key?.startsWith('indent:')), 'no staircase')
  const arrows = view.findAll({ type: 'Text', text: '↓' }).filter((t) => /link:/.test(t.path))
  assert.equal(arrows.length, 3, 'an arrow from each card down to the one it sits on')
  assert.ok(arrows.every((a) => a.props.muted))
  assert.equal(view.find({ testId: 'link:PROJ-1_2' })?.props.justify, 'center', 'centered between the cards')
  assert.match(node(view, 'PROJ-1_2')?.description ?? '', /2 behind/)
  assert.equal(node(view, 'PROJ-1_2')?.current, true)
  assert.equal(node(view, 'PROJ-1_1')?.current, false)
  assert.equal(node(view, 'PROJ-1_2')?.border, 'warning', 'border takes the worst state')
  assert.equal(node(view, 'PROJ-1_1')?.border, 'success')
  const name = view.find({ type: 'Text', text: 'PROJ-1_2' })
  assert.ok(name && !name.props.truncate, 'full branch name')
  assert.equal(view.find({ type: 'Badge', text: '2 behind' })?.props.tone, 'warning')
  await view.unmount()
})

test('warns about a branch in another worktree and a missing parent', async () => {
  const view = await show(
    stack([
      entry(1, { worktree: '/code/wt1' }),
      entry(2, { parent: null, parentReason: 'missing', ahead: null, behind: null })
    ])
  )
  const callout = (label: RegExp) => view.find({ type: 'Callout', label })?.text ?? ''
  assert.match(callout(/another worktree/), /PROJ-1_1 \(\/code\/wt1\)/)
  assert.match(callout(/No parent/), /PROJ-1_2/)
  await view.unmount()
})

test('on a stack ready to close out, branches checked out elsewhere are a note that Close out moves them, not a warning', async () => {
  const merged = { merged: true, inDefault: true }
  const view = await show(stack([entry(1, { ...merged, worktree: '/code/wt1' }), entry(2, { ...merged, worktree: '/code/wt2' })]), {
    kind: 'ok',
    byBranch: { 'PROJ-1_1': prInfo(1, 'develop', { state: 'MERGED' }), 'PROJ-1_2': prInfo(2, 'develop', { state: 'MERGED' }) }
  })
  const callout = view.find({ type: 'Callout', label: /Checked out in other workspaces/ })
  assert.ok(callout)
  assert.notEqual(callout!.props.tone, 'warning')
  assert.match(callout!.text, /PROJ-1_1 \(\/code\/wt1\), PROJ-1_2 \(\/code\/wt2\)\. Close out moves them off their branches first\./)
  assert.ok(!callout!.text.includes('Restack'), 'Restack is no longer offered here')
  await view.unmount()

  const open = await show(stack([entry(1, { worktree: '/code/wt1' }), entry(2, { worktree: '/code/wt2' })]))
  assert.match(open.find({ type: 'Callout', label: /another worktree/ })?.text ?? '', /Restacking would skip them\./, 'two branches: them')
  await open.unmount()
})

const summary = (key: string, overrides: Partial<StackSummary> = {}): StackSummary => ({
  key,
  repos: ['api'],
  branches: [`${key}_1`, `${key}_2`],
  workspaces: 1,
  focused: false,
  lastCommitAt: Date.now(),
  authors: { mine: 2, others: [] },
  perRepo: [{ repo: 'api', branches: 2, unpushed: 0, workspaces: 1 }],
  ...overrides
})
const counted = (counts: Partial<Omit<Extract<StackStatus, { kind: 'ok' }>, 'kind'>>): StackStatus => ({
  kind: 'ok',
  open: 0,
  merged: 0,
  declined: 0,
  none: 0,
  repos: [],
  ...counts
})

/** The panel with the focus on `focused` and the stacks list answering `stacks`; records each stack.get's key. */
async function showList(focused: StackView, stacks: StackSummary[], statuses: Record<string, StackStatus> = {}, unmatched: string[] = [], noBase: string[] = []) {
  const reads: (string | null)[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': (input: { key?: string } | null) => {
        reads.push(input?.key ?? null)
        if (!input?.key) return focused
        if (input.key === 'GONE-1') return { kind: 'gone', key: 'GONE-1' }
        return { ...stack([entry(1), entry(2)]), key: input.key, current: null }
      },
      'prs.get': () => noPrs,
      'stacks.list': () => ({ stacks, unmatched, noBase }),
      'stacks.status': ({ key }: { key: string }) => statuses[key] ?? counted({ open: 1 })
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  return { view, reads }
}

/** The list's group headings, in drawn order. */
const groupHeadings = (view: View) =>
  view
    .findAll({ type: 'Text' })
    .filter((t) => /heading:[^/]*$/.test(t.path))
    .map((t) => t.text)
/** A stack card's texts, badges included, in drawn order, joined by spaces. */
const cardText = (view: View, key: string) =>
  view
    .findAll({})
    .filter((e) => e.path.includes(`stack:${key}/`) && (e.type === 'Text' || e.type === 'Badge'))
    .map((e) => e.text)
    .join(' ')

test('each stack is its own bordered card, pressed anywhere to open; the focused one has the accent border', async () => {
  const { view, reads } = await showList({ kind: 'standalone', branch: 'develop' }, [summary('A-1', { focused: true }), summary('B-1')])
  const card = (key: string) => view.findAll({ type: 'Box' }).find((b) => b.path.endsWith(`stackcard:${key}`))
  assert.equal(card('A-1')?.props.border, 'accent')
  assert.equal(card('B-1')?.props.border, true)
  assert.equal(card('B-1')?.props.radius, 'md')
  assert.match(view.find({ testId: 'stack:B-1' })?.path ?? '', /stackcard:B-1/, 'the row sits inside its card')
  await view.press({ testId: 'stack:B-1' })
  assert.equal(reads.at(-1), 'B-1')
  await view.unmount()
})

test('not on a stack, the panel opens on every stack: ready to close out first, each with its PR state', async () => {
  for (const focused of [
    { kind: 'standalone', branch: 'develop' },
    { kind: 'none', reason: 'no-workspace' },
    { kind: 'none', reason: 'detached' }
  ] as StackView[]) {
    const { view } = await showList(focused, [summary('A-1'), summary('B-1', { repos: ['api', 'web'], workspaces: 0 })], {
      'B-1': counted({ merged: 2 })
    })
    assert.equal(view.find({ type: 'Heading' })?.text, 'Stacked PRs')
    const groups = groupHeadings(view)
    assert.deepEqual(groups, ['Ready to close out', 'In progress'])
    const ready = view.find({ testId: 'stack:B-1' })
    assert.match(cardText(view, 'B-1'), /2 repos · 2 branches/)
    assert.match(ready?.path ?? '', /group:Ready to close out/)
    assert.match(view.find({ testId: 'stack:A-1' })?.path ?? '', /group:In progress/)
    assert.ok(view.find({ type: 'Badge', text: 'ready to close out' }))
    assert.ok(view.find({ type: 'Badge', text: '1 open' }))
    assert.ok(!view.find({ type: 'Button', text: /All stacks/ }), 'the list is home: nothing to go back to')
    await view.unmount()
  }
})

test("stacks that aren't yours list after yours: Shared, then Not mine, saying who wrote it", async () => {
  const { view } = await showList(
    { kind: 'standalone', branch: 'develop' },
    [
      summary('NOT-1', { authors: { mine: 0, others: [{ name: 'Dana Reyes', commits: 3 }] } }),
      summary('MIX-1', { authors: { mine: 1, others: [{ name: 'Dana Reyes', commits: 2 }] } }),
      summary('A-1')
    ],
    { 'NOT-1': counted({ merged: 2 }) }
  )
  const groups = groupHeadings(view)
  assert.deepEqual(groups, ['In progress', 'Shared', 'Not mine'])
  const notMine = view.find({ testId: 'stack:NOT-1' })
  assert.match(notMine?.path ?? '', /group:Not mine/)
  assert.match(cardText(view, 'NOT-1'), /api · 2 branches · 1 workspace · by Dana Reyes/)
  assert.ok(!view.find({ type: 'Badge', text: 'not mine' }), 'the group says it; the card needs no badge')
  assert.ok(view.find({ type: 'Badge', text: 'you 1 · Dana 2' }), 'a shared card shows its split')
  await view.unmount()
})

test("the list says when user.email matches no commit in a repo, so its stacks aren't sorted by owner", async () => {
  const { view } = await showList({ kind: 'standalone', branch: 'develop' }, [summary('A-1', { authors: null })], {}, ['api'])
  assert.ok(view.find({ type: 'Text', text: /Your git email \(user\.email\) matches no commit in api, so its stacks aren't sorted by who wrote them\. Add your other emails in Settings, under Stacked PRs\./ }))
  await view.unmount()
})

test('the list says when a repo has no base branch, and how to set it', async () => {
  const { view } = await showList({ kind: 'standalone', branch: 'develop' }, [summary('A-1', { authors: null })], {}, [], ['api'])
  assert.ok(view.find({ type: 'Text', text: /No base branch found on origin for api, so its stacks aren't sorted by who wrote them\. Set it in the repo: git config stacked-prs\.base <branch>/ }))
  assert.ok(!view.find({ type: 'Text', text: /Your git email/ }))
  await view.unmount()
})

/** The panel on a focused stack whose commits `authors` wrote, with `storage` as the plugin's storage. */
async function showOwned(authors: StackAuthors, storage: Record<string, JsonValue> = {}) {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    storage,
    requests: {
      'stack.get': () => ({ ...stack([entry(1), entry(2)]), authors }),
      'prs.get': () => noPrs,
      'stacks.list': () => ({ stacks: [summary('PROJ-1', { authors })], unmatched: [] }),
      'stacks.status': () => counted({ open: 1 })
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  return { view, host }
}
const sharedAuthors: StackAuthors = { mine: 2, others: [{ name: 'Dana Reyes', commits: 4 }] }

test('a shared stack asks whose it is; Mine or Not mine saves a claim that files it in that group', async () => {
  for (const [answer, claim, group] of [
    ['Mine', 'mine', 'In progress'],
    ['Not mine', 'not-mine', 'Not mine']
  ] as const) {
    const { view, host } = await showOwned(sharedAuthors)
    const ask = view.find({ type: 'Callout', label: /Shared/ })
    assert.match(ask?.text ?? '', /You wrote 2 of 6 commits; Dana Reyes 4\. Whose is it\?/)
    await view.press({ type: 'Button', text: answer })
    assert.deepEqual(host.data().storage.claims, { 'PROJ-1': claim })
    assert.ok(!view.find({ type: 'Callout', label: /Shared/ }), 'answered')
    await view.press({ type: 'Button', text: /All stacks/ })
    assert.match(view.find({ testId: 'stack:PROJ-1' })?.path ?? '', new RegExp(`group:${group}`))
    await view.unmount()
  }
})

test('a claimed stack says so, and Undo takes the claim back', async () => {
  const { view, host } = await showOwned(sharedAuthors, { claims: { 'PROJ-1': 'not-mine', 'OTHER-1': 'mine' } })
  assert.ok(!view.find({ type: 'Callout', label: /Shared/ }))
  assert.ok(view.find({ type: 'Text', text: /^Claimed as not yours\. You wrote 2 of 6 commits; Dana Reyes 4\.$/ }))
  await view.press({ type: 'Button', text: 'Undo' })
  assert.deepEqual(host.data().storage.claims, { 'OTHER-1': 'mine' })
  assert.ok(view.find({ type: 'Callout', label: /Shared/ }), 'asks again')
  await view.unmount()
})

test('only a shared stack can be claimed', async () => {
  for (const authors of [{ mine: 3, others: [] }, { mine: 0, others: [{ name: 'Dana Reyes', commits: 3 }] }]) {
    const { view } = await showOwned(authors)
    assert.ok(!view.find({ type: 'Callout', label: /Shared/ }))
    assert.ok(!view.find({ type: 'Button', text: 'Mine' }))
    assert.ok(!view.find({ type: 'Button', text: 'Undo' }))
    await view.unmount()
  }
})

test('a card shows a spinner where its PR pills go until they land, as a stack card does', async () => {
  const list = (statuses: Record<string, StackStatus>) => ({ stacks: [summary('A-1')], statuses })
  const loading = await mount(() => <panel.PanelView {...viewProps} list={list({})} />)
  assert.match(loading.find({ type: 'Spinner', label: "Checking A-1's PRs" })?.path ?? '', /stack:A-1/)
  assert.ok(!loading.find({ type: 'Badge', text: /PRs…/ }))
  await loading.unmount()
  const landed = await mount(() => <panel.PanelView {...viewProps} list={list({ 'A-1': counted({ open: 1 }) })} />)
  assert.ok(!landed.find({ type: 'Spinner' }))
  assert.ok(landed.find({ type: 'Badge', text: '1 open' }))
  await landed.unmount()
})

test('the header counts the stacks above the fold', async () => {
  const { view } = await showList({ kind: 'standalone', branch: 'develop' }, [
    summary('NEW-1'),
    summary('NEW-2'),
    summary('OLD-1', { workspaces: 0, lastCommitAt: Date.now() - 90 * 86_400_000 })
  ])
  assert.ok(view.find({ type: 'Text', text: '2 stacks' }))
  await view.unmount()
})

test("older stacks fold away, and their PRs aren't read until the fold opens", async () => {
  const asked: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stacks.list': () => ({
        stacks: [summary('NEW-1'), summary('OLD-1', { workspaces: 0, lastCommitAt: Date.now() - 90 * 86_400_000 })],
        unmatched: []
      }),
      'stacks.status': ({ key }: { key: string }) => (asked.push(key), counted({ merged: 1 }))
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(asked, ['NEW-1'])
  const fold = view.find({ type: 'Collapsible' })
  assert.equal(fold?.props.title, '1 older stack')
  assert.equal(fold?.props.open, false)
  assert.ok(!view.find({ testId: 'stack:OLD-1' }), 'folded')
  await view.toggle({ type: 'Collapsible' })
  assert.deepEqual(asked, ['NEW-1', 'OLD-1'], 'opening it reads their PRs')
  assert.ok(view.find({ testId: 'stack:OLD-1' }))
  await view.unmount()
})

/** Where a stack's card sits in the list: the group it's under. */
const groupOf = (view: View, key: string) => /group:([^/]+)/.exec(view.find({ testId: `stack:${key}` })?.path ?? '')?.[1]

test('before its PRs are read again, a card sits where they last placed it, with their pills and a spinner', async () => {
  const list = { stacks: [summary('A-1'), summary('B-1')], statuses: {}, placed: { 'A-1': counted({ merged: 2 }) } }
  const view = await mount(() => <panel.PanelView {...viewProps} list={list} />)
  assert.equal(groupOf(view, 'A-1'), 'Ready to close out')
  assert.match(cardText(view, 'A-1'), /ready to close out/, 'the pills it last had')
  assert.ok(view.find({ type: 'Spinner', label: "Checking A-1's PRs" }), 'while they are checked again')
  assert.equal(groupOf(view, 'B-1'), 'In progress', 'never read: in progress until it is')
  await view.unmount()
})

test("cards move once, when every recent stack's PRs are in, and the list keeps where they went", async () => {
  const answers: Record<string, StackStatus | Promise<StackStatus>> = { 'A-1': counted({ merged: 2 }), 'B-1': counted({ open: 1 }) }
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stack.fetch': () => ({ ok: true }),
      'stacks.list': () => ({ stacks: [summary('A-1'), summary('B-1')], unmatched: [] }),
      'stacks.status': ({ key }: { key: string }) => answers[key]
    }
  })
  const view = await mount(panel, { host })
  assert.equal(groupOf(view, 'A-1'), 'Ready to close out')
  assert.equal(groupOf(view, 'B-1'), 'In progress')

  const heldA = deferred<StackStatus>()
  answers['A-1'] = heldA.promise
  answers['B-1'] = counted({ merged: 1 })
  const pressing = view.press({ type: 'IconButton', label: 'Refresh' })
  await new Promise((r) => setTimeout(r, 20))
  assert.match(cardText(view, 'B-1'), /ready to close out/, 'a pill changes as soon as its PRs land')
  assert.equal(groupOf(view, 'B-1'), 'In progress', 'but its card waits for the rest')
  assert.equal(groupOf(view, 'A-1'), 'Ready to close out')
  assert.ok(view.find({ type: 'Spinner', label: "Checking A-1's PRs" }))

  heldA.resolve(counted({ open: 1 }))
  await pressing
  assert.equal(groupOf(view, 'A-1'), 'In progress')
  assert.equal(groupOf(view, 'B-1'), 'Ready to close out')
  assert.ok(!view.find({ type: 'Spinner' }))
  assert.deepEqual(host.data().storage.listStatuses, { 'A-1': counted({ open: 1 }), 'B-1': counted({ merged: 1 }) })
  await view.unmount()
})

test("the list's PRs are read alongside the fetch from origin, and again only for stacks the fetch changed", async () => {
  const asked: string[] = []
  let fetchHeld: { promise: Promise<void>; resolve: () => void } | null = null
  let listed = [summary('A-1'), summary('B-1')]
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stack.fetch': async () => {
        await fetchHeld?.promise
        return { ok: true }
      },
      'stacks.list': () => ({ stacks: listed, unmatched: [] }),
      'stacks.status': ({ key }: { key: string }) => (asked.push(key), counted({ open: 1 }))
    }
  })
  const view = await mount(panel, { host })
  asked.length = 0

  fetchHeld = deferred()
  const pressing = view.press({ type: 'IconButton', label: 'Refresh' })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual([...asked].sort(), ['A-1', 'B-1'], 'read while origin is fetched')

  // The fetch brought B-1 a branch from origin, which its PR counts include.
  listed = [summary('A-1'), summary('B-1', { branches: ['B-1_1', 'B-1_2', 'B-1_3'] })]
  fetchHeld.resolve()
  await pressing
  assert.deepEqual([...asked].sort(), ['A-1', 'B-1', 'B-1'], 'only B-1 is read again')
  assert.ok(!view.find({ type: 'Spinner' }))
  await view.unmount()
})

test('the list marks the focused stack, and says when there are none', async () => {
  const { view } = await showList({ kind: 'standalone', branch: 'develop' }, [summary('A-1', { focused: true })])
  assert.match(cardText(view, 'A-1'), /this workspace/)
  await view.unmount()
  const empty = await showList({ kind: 'standalone', branch: 'develop' }, [])
  assert.match(empty.view.summary().join('\n'), /No stacks/)
  await empty.view.unmount()
})

test('a stack opened from the list reads by key, with All stacks back to the list', async () => {
  const { view, reads } = await showList({ kind: 'standalone', branch: 'develop' }, [summary('A-1')])
  await view.press({ testId: 'stack:A-1' })
  assert.equal(reads.at(-1), 'A-1')
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /A-1/)
  assert.deepEqual(nodes(view).map((n) => n.label), ['PROJ-1_2', 'PROJ-1_1', 'develop'])
  await view.press({ type: 'Button', text: /All stacks/ })
  assert.ok(view.find({ testId: 'stack:A-1' }), 'back on the list')
  await view.unmount()
})

test('a stack opened from the list stays until focus changes, then the panel follows the focus', async () => {
  const { view, reads } = await showList(stack([entry(1)]), [summary('A-1')])
  assert.equal(reads.at(-1), null, 'on a stack: shows it')
  assert.ok(view.find({ type: 'Button', text: /All stacks/ }), 'with the list one press away')
  await view.press({ type: 'Button', text: /All stacks/ })
  await view.press({ testId: 'stack:A-1' })
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.equal(reads.at(-1), 'A-1', 'Refresh keeps the opened stack')
  await view.emit('workspace.changed', { context: { workspaceId: 'ws-2', branch: 'PROJ-1_1', displayName: 'x', terminals: [] } })
  assert.equal(reads.at(-1), null, 'a focus change follows the focus again')
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /PROJ-1/)
  await view.unmount()
})

test("with none of its branches checked out, Update and Restack wait and say why; a stack that's gone says so", async () => {
  const { view } = await showList({ kind: 'standalone', branch: 'develop' }, [summary('A-1'), summary('GONE-1')])
  await view.press({ testId: 'stack:A-1' })
  assert.equal(button(view, /^Restack/)?.disabled, true)
  assert.equal(button(view, /^Update/)?.disabled, true)
  assert.ok(view.find({ type: 'Text', text: /None of A-1's branches is checked out/ }))
  await view.press({ type: 'Button', text: /All stacks/ })
  await view.press({ testId: 'stack:GONE-1' })
  assert.match(view.summary().join('\n'), /GONE-1 is gone/)
  await view.unmount()
})

test('reloads when the focused workspace changes', async () => {
  let calls = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: { 'stack.get': () => (calls++, stack([entry(1)])), 'prs.get': () => noPrs }
  })
  const view = await mount(panel, { host })
  const before = calls
  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-2', branch: 'PROJ-1_1', displayName: 'x', terminals: [] }
  })
  assert.equal(calls, before + 2, "a first look reads git before origin's fetch, and again after it")
  await view.unmount()
})

test('reloads when the panel comes back into view, and on Refresh', async () => {
  let calls = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: { 'stack.get': () => (calls++, stack([entry(1)])), 'prs.get': () => noPrs }
  })
  const view = await mount(panel, { host })
  const loaded = calls
  await view.setVisible(false)
  assert.equal(calls, loaded)
  await view.setVisible(true)
  assert.equal(calls, loaded + 1)
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.equal(calls, loaded + 2)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('keeps the Stacked PRs title and shows loading under it before the first answer', async () => {
  const view = await mount(() => <panel.PanelView {...viewProps} current={null} prs={null} loading />)
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /^Stacked PRs/)
  assert.ok(view.find({ type: 'Spinner' }), 'loading shown under the title')
  assert.equal(view.find({ type: 'IconButton', label: 'Refresh' })?.disabled, true)
  await view.unmount()
})

test('a refresh keeps the list and disables Refresh until the answer comes', async () => {
  const view = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} prs={noPrs} loading />)
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /^Stacked PRs/)
  assert.equal(nodes(view).length, 2, 'tree stays')
  assert.equal(view.find({ type: 'IconButton', label: 'Refresh' })?.disabled, true)
  await view.unmount()
})

test('shows the stack key under the title', async () => {
  const view = await show(stack([entry(1)]))
  assert.ok(view.find({ type: 'Text', text: /PROJ-1/ }), 'key shown')
  assert.equal(view.find({ type: 'IconButton', label: 'Refresh' })?.disabled, false)
  await view.unmount()
})

test('shows each branch PR: number, state, draft', async () => {
  const view = await show(
    stack([entry(1), entry(2), entry(3)]),
    {
      kind: 'ok',
      byBranch: {
        'PROJ-1_1': prInfo(11, 'develop', { state: 'MERGED' }),
        'PROJ-1_2': prInfo(12, 'PROJ-1_1', { draft: true })
      }
    }
  )
  const item = (label: string) => node(view, label)?.description ?? ''
  assert.match(item('PROJ-1_1'), /PR #11 merged/)
  assert.match(item('PROJ-1_2'), /PR #12 draft/)
  assert.match(item('PROJ-1_3'), /no PR/)
  const pill = view.find({ type: 'Button', text: 'PR #12 draft' })
  assert.equal(pill?.props.size, 'xs', 'a pill-sized button')
  assert.ok(pill?.path.includes('pr:PROJ-1_2'), "in the card's right column, top right, where the spinner was")
  await view.press(pill!)
  assert.deepEqual(view.host.callsOf('shell.openExternal'), [{ url: 'https://bitbucket.org/ws/repo/pull-requests/12' }], 'pressing it opens the PR')
  assert.equal(view.find({ type: 'Callout', label: /wrong branch/ }), null)
  await view.unmount()
})

test('flags an open PR that targets something other than its parent', async () => {
  const view = await show(stack([entry(1), entry(2)]), {
    kind: 'ok',
    byBranch: { 'PROJ-1_2': prInfo(12, 'develop') }
  })
  const callout = view.find({ type: 'Callout', label: /wrong branch/ })?.text ?? ''
  assert.match(callout, /PROJ-1_2: PR #12 → develop, should be PROJ-1_1/)
  await view.unmount()
})

test('a merged PR or a missing parent is not flagged as a wrong target', async () => {
  const view = await show(
    stack([entry(1), entry(2, { parent: null, parentReason: 'missing', ahead: null, behind: null })]),
    {
      kind: 'ok',
      byBranch: { 'PROJ-1_1': prInfo(11, 'main', { state: 'MERGED' }), 'PROJ-1_2': prInfo(12, 'develop') }
    }
  )
  assert.equal(view.find({ type: 'Callout', label: /wrong branch/ }), null)
  await view.unmount()
})

test('PR loading and unavailable states show inside, under the stack', async () => {
  const loading = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} prs={null} loading />)
  assert.ok(loading.find({ testId: 'card:PROJ-1_1' }) && loading.find({ testId: 'card:default:develop' }), 'both cards drawn')
  assert.ok(!loading.find({ type: 'Text', text: /Loading PRs/ }), 'no loading line under the stack')
  const spinners = loading.findAll({ type: 'Spinner' }).filter((p) => p.path.includes('card:'))
  assert.deepEqual(
    spinners.map((sp) => sp.props.label),
    ['Checking PROJ-1_1', 'Checking develop'],
    'one spinner per card, the base included'
  )
  assert.ok(spinners.every((sp) => sp.path.includes('spinner:')), "each in the header's end slot, the same spot on every card")
  assert.ok(!loading.find({ testId: 'card:PROJ-1_1' })?.text.includes('in sync'), 'no verdict before the PRs')
  assert.match(loading.find({ testId: 'card:PROJ-1_1' })?.text ?? '', /1 ahead/, 'the detail line is there while loading, so the card keeps its size')
  await loading.unmount()

  for (const [prs, text] of [
    [{ kind: 'unavailable', reason: 'cli-missing', host: 'GitHub' }, /gh not found/],
    [{ kind: 'unavailable', reason: 'no-host' }, /not on Bitbucket or GitHub/],
    [{ kind: 'unavailable', reason: 'failed', message: '✗ 401 Unauthorized' }, /401 Unauthorized/]
  ] as const) {
    const view = await show(stack([entry(1)]), prs as PrsView)
    assert.match(view.find({ type: 'Heading' })?.text ?? '', /^Stacked PRs/)
    assert.ok(view.find({ type: 'Text', text }), JSON.stringify(prs))
    await view.unmount()
  }
})

test('asks for PRs only when there is a stack', async () => {
  let prCalls = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: { 'stack.get': () => ({ kind: 'standalone', branch: 'PROJ-9' }), 'prs.get': () => (prCalls++, noPrs) }
  })
  const view = await mount(panel, { host })
  assert.equal(prCalls, 0)
  await view.unmount()
})

const button = (view: Awaited<ReturnType<typeof mount>>, label: RegExp) => view.find({ type: 'Button', text: label })

const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens'
const signedOut: PrsView = { kind: 'unavailable', reason: 'signed-out', host: 'Bitbucket' }
const rejected: PrsView = { kind: 'unavailable', reason: 'rejected', host: 'Bitbucket', message: 'Bitbucket rejected the saved token.' }
const connected: PrsView = { kind: 'ok', host: 'Bitbucket', byBranch: { 'PROJ-1_1': prInfo(5, 'develop') } }
type Status = BitbucketStatus

/** The panel on a Bitbucket stack whose PRs read as `prs()` and whose account reads as `status()`, with `extra` requests beside. */
async function onBitbucket(prs: () => PrsView, status: () => Status = () => ({ state: 'signed-out' }), extra: Record<string, unknown> = {}) {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: { 'stack.get': () => stack([entry(1), entry(2)]), 'prs.get': prs, 'bitbucket.status': status, ...extra }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  return view
}
const page = (view: View) => view.find({ type: 'Heading', text: 'Atlassian' })

test('a signed-out Bitbucket stack says so in one line near the top, with Connect, and no form on the page', async () => {
  const view = await onBitbucket(() => signedOut)
  const callout = view.find({ type: 'Callout', label: "Bitbucket isn't connected" })
  assert.ok(callout, 'a compact callout')
  assert.ok(drawnAbove(callout, view.find({ testId: 'card:PROJ-1_2' })), 'above the cards, so a tall stack keeps it in view')
  assert.ok(button(view, /^Connect$/)?.path.startsWith(callout!.path))
  assert.equal(view.find({ type: 'Input' }), null, 'the form lives on its own page')
  assert.equal(view.find({ type: 'Text', text: /PRs: Bitbucket/ }), null, 'no second line saying the same under the cards')
  await view.unmount()
})

test('Connect opens the Atlassian page; connecting there saves, says so, and Back shows the PRs read with it', async () => {
  const sent: unknown[] = []
  let signedIn = false
  const view = await onBitbucket(
    () => (signedIn ? connected : signedOut),
    () => (signedIn ? { state: 'connected', email: 'jo@example.com' } : { state: 'signed-out' }),
    { 'bitbucket.connect': (input: { email: string; token: string }) => (sent.push(input), (signedIn = true), { ok: true }) }
  )
  await view.press({ type: 'Button', text: 'Connect' })
  assert.ok(page(view), 'the Atlassian page')
  assert.equal(view.find({ testId: 'card:PROJ-1_1' }), null, 'in place of the stack')
  assert.equal(view.find({ type: 'Input', label: 'Bitbucket API token' })?.props.type, 'password')
  assert.match(view.find({ type: 'Text', text: /read:pullrequest:bitbucket/ })?.text ?? '', /write:pullrequest:bitbucket/, 'the scopes the token needs')
  assert.equal(button(view, /^Save$/)?.disabled, true, 'nothing to save yet')
  assert.equal(button(view, /^Connect$/), null, 'one Save for the whole page')

  await view.type({ type: 'Input', label: 'Atlassian email' }, 'jo@example.com')
  await view.type({ type: 'Input', label: 'Bitbucket API token' }, 'secret-tok')
  await view.press({ type: 'Button', text: 'Save' })
  assert.deepEqual(sent, [{ email: 'jo@example.com', token: 'secret-tok' }])
  assert.match(view.find({ type: 'Callout', label: 'Connected' })?.text ?? '', /jo@example\.com.*A token is saved/)
  assert.equal(view.find({ type: 'Input', label: 'Bitbucket API token' }), null, 'the form is gone once connected')
  assert.ok(!JSON.stringify([view.tree(), view.persisted, view.host.data()]).includes('secret-tok'), 'the token is kept and shown nowhere in the panel')

  await view.press({ type: 'Button', text: /Back/ })
  assert.equal(page(view), null)
  assert.match(view.find({ testId: 'card:PROJ-1_1' })?.text ?? '', /#5/, 'the PRs read with the new token')
  assert.equal(view.find({ type: 'Callout', label: /Bitbucket/ }), null)
  await view.unmount()
})

test('a refused Connect keeps the email, clears the token and says why, on the page', async () => {
  const view = await onBitbucket(() => signedOut, undefined, {
    'bitbucket.connect': () => ({ ok: false, message: 'Bitbucket rejected that email and token.' })
  })
  await view.press({ type: 'Button', text: 'Connect' })
  await view.type({ type: 'Input', label: 'Atlassian email' }, 'jo@example.com')
  await view.type({ type: 'Input', label: 'Bitbucket API token' }, 'bad', { submit: true })
  assert.equal(view.valueOf({ type: 'Input', label: 'Atlassian email' }), 'jo@example.com')
  assert.equal(view.valueOf({ type: 'Input', label: 'Bitbucket API token' }), '')
  assert.equal(view.find({ type: 'Text', text: 'Bitbucket rejected that email and token.' })?.props.tone, 'danger')
  await view.unmount()
})

test('a saved token Bitbucket rejects is called out near the top; its page says why, with the form and Disconnect', async () => {
  const view = await onBitbucket(
    () => rejected,
    () => ({ state: 'rejected', email: 'jo@example.com', message: 'Bitbucket rejected the saved token.' })
  )
  const callout = view.find({ type: 'Callout', label: 'Bitbucket rejected the saved token' })
  assert.ok(drawnAbove(callout, view.find({ testId: 'card:PROJ-1_2' })))
  await view.press({ type: 'Button', text: 'Connect again' })
  assert.ok(page(view))
  assert.match(view.find({ type: 'Callout', label: /rejected/ })?.text ?? '', /jo@example\.com/)
  assert.ok(view.find({ type: 'Input', label: 'Bitbucket API token' }))
  assert.ok(button(view, /^Disconnect$/))
  await view.unmount()
})

/** The panel on the list (focus on develop) with one stack, and the Bitbucket account reading as `status()`. */
async function onList(status: () => Status, extra: Record<string, unknown> = {}) {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stacks.list': () => ({ stacks: [], unmatched: [] }),
      'bitbucket.status': status,
      ...extra
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  return view
}

test('a connected Bitbucket stack has nothing to call out', async () => {
  const view = await onBitbucket(() => connected, () => ({ state: 'connected', email: 'jo@example.com' }))
  assert.equal(view.find({ type: 'Callout', label: /Bitbucket/ }), null)
  assert.equal(button(view, /Disconnect/), null, 'Disconnect lives on the Bitbucket page')
  await view.unmount()
})

test('the connected page offers Replace token and Disconnect; Disconnect removes it and shows the form', async () => {
  let saved = true
  const view = await onList(() => (saved ? { state: 'connected', email: 'jo@example.com' } : { state: 'signed-out' }), {
    'bitbucket.disconnect': () => ((saved = false), { ok: true })
  })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  assert.ok(page(view))
  assert.equal(view.find({ type: 'Input', label: 'Bitbucket API token' }), null)
  await view.press({ type: 'Button', text: 'Replace token' })
  assert.ok(view.find({ type: 'Input', label: 'Bitbucket API token' }), 'Replace token shows the form')
  await view.press({ type: 'Button', text: 'Disconnect' })
  assert.equal(saved, false)
  assert.ok(view.find({ type: 'Input', label: 'Atlassian email' }), 'the form, to connect again')
  assert.equal(button(view, /^Disconnect$/), null, 'nothing left to disconnect')
  await view.unmount()
})

test('with no key store, the stack says Bitbucket cannot be connected here, and its page has no form', async () => {
  const view = await onBitbucket(() => ({ ...signedOut, noKeyStore: true }) as PrsView, () => ({ state: 'no-key-store' }))
  const callout = view.find({ type: 'Callout', label: "Bitbucket can't be connected here" })
  assert.match(callout?.text ?? '', /no key store/)
  assert.equal(button(view, /^Connect$/), null)
  await view.unmount()
  const list = await onList(() => ({ state: 'no-key-store' }))
  await list.press({ type: 'IconButton', label: 'Atlassian' })
  assert.match(list.find({ type: 'Callout', label: "Bitbucket can't be connected here" })?.text ?? '', /no key store/)
  assert.equal(list.find({ type: 'Input', label: 'Bitbucket API token' }), null)
  await list.unmount()
})

test('one Save on the Atlassian page sets the Jira team and connects Bitbucket; a refusal from Bitbucket still keeps the Jira team', async () => {
  const sent: unknown[] = []
  let accept = false
  const view = await onList(() => (accept && sent.length ? { state: 'connected', email: 'jo@example.com' } : { state: 'signed-out' }), {
    'bitbucket.connect': (input: { email: string; token: string }) => (sent.push(input), accept ? { ok: true } : { ok: false, message: 'Bitbucket rejected that email and token.' })
  })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  await view.type({ type: 'Input', label: 'Jira team' }, 'acme')
  await view.type({ type: 'Input', label: 'Atlassian email' }, 'jo@example.com')
  await view.type({ type: 'Input', label: 'Bitbucket API token' }, 'bad')
  await view.press({ type: 'Button', text: 'Save' })
  assert.equal(view.host.data().storage.jiraTeam, 'acme', 'Jira saved')
  assert.equal(view.find({ type: 'Text', text: 'Bitbucket rejected that email and token.' })?.props.tone, 'danger', "and Bitbucket's refusal shown")
  assert.ok(drawnAbove(view.find({ type: 'Text', text: 'Bitbucket rejected that email and token.' }), view.find({ type: 'Heading', text: 'Jira' })), 'in the Bitbucket section')

  await view.type({ type: 'Input', label: 'Bitbucket API token' }, 'good')
  accept = true
  await view.type({ type: 'Input', label: 'Bitbucket API token' }, '', { submit: true })
  assert.deepEqual(sent.at(-1), { email: 'jo@example.com', token: 'good' }, 'Enter in a field saves too')
  assert.ok(view.find({ type: 'Callout', label: 'Connected' }))
  await view.unmount()
})

test('Save shows the connection as steps while Bitbucket checks it, then Connected; the form waits out of the way', async () => {
  const held = deferred<{ ok: true } | { ok: false; message: string }>()
  let connected = false
  const view = await onList(() => (connected ? { state: 'connected', email: 'jo@example.com' } : { state: 'signed-out' }), {
    'bitbucket.connect': () => held.promise
  })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  await view.type({ type: 'Input', label: 'Atlassian email' }, 'jo@example.com')
  await view.type({ type: 'Input', label: 'Bitbucket API token' }, 'tok')
  const saving = view.press({ type: 'Button', text: 'Save' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(view.find({ type: 'Input', label: 'Bitbucket API token' }), null, 'the form steps aside while it runs')
  assert.ok(view.find({ type: 'Text', text: 'Check the token with Bitbucket' }), 'first step')
  assert.ok(view.find({ type: 'Text', text: "Save it in Orca's encrypted secrets" }), 'second step, waiting')
  assert.equal(button(view, /^Saving/)?.disabled, true)
  connected = true
  held.resolve({ ok: true })
  await saving
  assert.ok(view.find({ type: 'Callout', label: 'Connected' }))
  assert.equal(view.find({ type: 'Text', text: 'Check the token with Bitbucket' }), null, 'the steps give way to the result')
  await view.unmount()
})

test("a refused token marks the check step, then brings the form back with Bitbucket's reason", async () => {
  const view = await onList(() => ({ state: 'signed-out' }), {
    'bitbucket.connect': () => ({ ok: false, message: 'Bitbucket rejected that email and token.' })
  })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  await view.type({ type: 'Input', label: 'Atlassian email' }, 'jo@example.com')
  await view.type({ type: 'Input', label: 'Bitbucket API token' }, 'bad')
  await view.press({ type: 'Button', text: 'Save' })
  assert.ok(view.find({ type: 'Input', label: 'Bitbucket API token' }), 'the form is back')
  assert.equal(view.find({ type: 'Text', text: 'Bitbucket rejected that email and token.' })?.props.tone, 'danger')
  assert.equal(view.find({ type: 'Text', text: 'Check the token with Bitbucket' }), null)
  await view.unmount()
})

test('Disconnect shows its step, then says it disconnected above the form it brings back', async () => {
  const held = deferred<{ ok: true }>()
  let saved = true
  const view = await onList(() => (saved ? { state: 'connected', email: 'jo@example.com' } : { state: 'signed-out' }), {
    'bitbucket.disconnect': () => held.promise
  })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  const disconnecting = view.press({ type: 'Button', text: 'Disconnect' })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(view.find({ type: 'Text', text: 'Remove the saved token' }))
  assert.equal(view.find({ type: 'Input', label: 'Atlassian email' }), null, 'no form until it has gone')
  saved = false
  held.resolve({ ok: true })
  await disconnecting
  const notice = view.find({ type: 'Callout', label: 'Disconnected' })
  assert.match(notice?.text ?? '', /removed/)
  assert.ok(drawnAbove(notice, view.find({ type: 'Input', label: 'Atlassian email' })), 'the reason the form is back, above it')
  await view.unmount()
})

test('the Atlassian page stays open across a panel reload, and Back closes it for good', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stacks.list': () => ({ stacks: [], unmatched: [] }),
      'bitbucket.status': { state: 'connected', email: 'jo@example.com' }
    }
  })
  const view = await mount(panel, { host, persisted: { plugin: { atlassianOpen: true } } })
  assert.ok(page(view), 'reopened where it was')
  assert.ok(view.find({ type: 'Callout', label: 'Connected' }), 'and asked Bitbucket again')
  await view.press({ type: 'Button', text: /Back/ })
  assert.equal(view.persisted.plugin.atlassianOpen, false)
  assert.ok(!JSON.stringify(view.persisted).includes('jo@example.com'), 'only whether it was open is kept')
  await view.unmount()
})

test('an email with no token says both are needed, and saves the rest', async () => {
  const sent: unknown[] = []
  const view = await onList(() => ({ state: 'signed-out' }), { 'bitbucket.connect': (input: unknown) => (sent.push(input), { ok: true }) })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  await view.type({ type: 'Input', label: 'Atlassian email' }, 'jo@example.com')
  await view.type({ type: 'Input', label: 'Jira team' }, 'acme')
  await view.press({ type: 'Button', text: 'Save' })
  assert.deepEqual(sent, [], 'nothing sent to Bitbucket')
  assert.equal(view.host.data().storage.jiraTeam, 'acme')
  assert.equal(view.find({ type: 'Text', text: /Enter both your Atlassian email and an API token/ })?.props.tone, 'danger')
  await view.unmount()
})

test('the Atlassian page sets the Jira Cloud team ticket links go to: only the part before .atlassian.net is typed', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    storage: { jiraTeam: 'old-team' },
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stacks.list': () => ({ stacks: [], unmatched: [] }),
      'bitbucket.status': { state: 'signed-out' }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  const field = { type: 'Input', label: 'Jira team' } as const
  assert.equal(view.valueOf(field), 'old-team', 'what was saved')
  const suffix = view.find({ type: 'Text', text: '.atlassian.net' })
  assert.ok(suffix, 'the fixed part, as text beside the field')
  assert.ok(drawnAbove(view.find({ type: 'Heading', text: 'Bitbucket' }), view.find({ type: 'Heading', text: 'Jira' })), 'a section each')

  await view.type(field, 'https://acme.atlassian.net/browse/PROJ-9', { replace: true })
  await view.press({ type: 'Button', text: 'Save' })
  assert.equal(view.host.data().storage.jiraTeam, 'acme', 'only the team is kept')
  assert.equal(view.valueOf(field), 'acme')
  assert.ok(view.find({ type: 'Text', text: /PROJ-123 links to acme\.atlassian\.net\/browse\/PROJ-123/ }), 'says where links go')

  await view.type(field, 'jira.acme.com', { replace: true })
  await view.press({ type: 'Button', text: 'Save' })
  assert.equal(view.host.data().storage.jiraTeam, 'acme', 'a non-Cloud address saves nothing')
  assert.equal(view.find({ type: 'Text', text: /Only Jira Cloud/ })?.props.tone, 'danger')

  await view.type(field, '', { replace: true })
  await view.press({ type: 'Button', text: 'Save' })
  assert.equal(view.host.data().storage.jiraTeam, '', 'empty: no links')
  assert.ok(view.find({ type: 'Text', text: /No ticket links/ }))
  await view.unmount()
})

test("Create a token on the Bitbucket page opens Atlassian's API token page", async () => {
  const view = await onBitbucket(() => signedOut)
  await view.press({ type: 'Button', text: 'Connect' })
  const create = button(view, /^Create a token$/)
  assert.equal(create?.props.icon, 'open-external', 'marked as opening the browser, like the PR and CI pills')
  await view.press(create!)
  assert.deepEqual(view.host.callsOf('shell.openExternal'), [{ url: TOKEN_PAGE }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a GitHub stack has no Bitbucket callout or action on its page', async () => {
  const view = await onBitbucket(() => ({ kind: 'ok', host: 'GitHub', byBranch: {} }))
  assert.equal(button(view, /Bitbucket|Connect/), null)
  assert.equal(view.find({ type: 'Callout', label: /Bitbucket/ }), null)
  await view.unmount()
})

test('the list calls out stacks Bitbucket can\'t read, says why on their pills, and opens the Bitbucket page from its header', async () => {
  const summary = (key: string, repo: string): StackSummary => ({
    key,
    repos: [repo],
    branches: [`${key}_1`],
    workspaces: 1,
    focused: false,
    lastCommitAt: Date.now(),
    authors: null,
    perRepo: [{ repo, branches: 1, unpushed: 0, workspaces: 1 }]
  })
  const unread = { kind: 'unavailable' as const, message: "Bitbucket isn't connected", reason: 'signed-out' as const, host: 'Bitbucket' as const }
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => ({ kind: 'standalone', branch: 'develop' }),
      'stacks.list': () => ({ stacks: [summary('PROJ-7', 'web'), summary('PROJ-8', 'api')], unmatched: [] }),
      'stacks.status': ({ key }: { key: string }) =>
        key === 'PROJ-7'
          ? { ...unread, repos: [{ repo: 'web', ...unread }] }
          : { kind: 'ok', open: 1, merged: 0, declined: 0, none: 0, repos: [{ repo: 'api', kind: 'ok', open: 1, merged: 0, declined: 0, none: 0 }] },
      'bitbucket.status': () => ({ state: 'signed-out' })
    }
  })
  const view = await mount(panel, { host })
  const callout = view.find({ type: 'Callout', label: "Bitbucket isn't connected" })
  assert.match(callout?.text ?? '', /PROJ-7/, 'names the stacks it hides PRs for')
  assert.ok(!(callout?.text ?? '').includes('PROJ-8'))
  assert.ok(drawnAbove(callout, view.find({ text: 'PROJ-7' })), 'above the stacks')
  assert.ok(view.find({ type: 'Badge', text: 'not connected' }), "the pill says why, not 'PRs unknown'")
  await view.press({ type: 'Button', text: 'Connect' })
  assert.ok(page(view))
  await view.press({ type: 'Button', text: /Back/ })
  assert.equal(page(view), null)
  assert.ok(view.find({ type: 'Callout', label: "Bitbucket isn't connected" }), 'back on the list')
  await view.press({ type: 'IconButton', label: 'Atlassian' })
  assert.ok(page(view), 'the header icon opens it too')
  await view.unmount()
})

test('Restack is enabled only when a branch above the first is behind', async () => {
  const behind = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1), entry(2, { behind: 1 })])} />)
  assert.equal(button(behind, /^Restack/)?.disabled, false)
  await behind.unmount()
  const inline = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1, { behind: 3 }), entry(2)])} />)
  assert.equal(button(inline, /^Restack/)?.disabled, true, "_1 behind develop is Update from develop's job")
  await inline.unmount()
})

test('Push counts the branches that differ from origin and is disabled when none do', async () => {
  const some = await mount(() => (
    <panel.PanelView {...viewProps} current={stack([entry(1, { needsPush: true }), entry(2, { needsPush: true }), entry(3)])} />
  ))
  assert.equal(button(some, /^Push/)?.text, 'Push 2 branches')
  assert.equal(button(some, /^Push/)?.disabled, false)
  await some.unmount()
  const none = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1), entry(2)])} />)
  assert.equal(button(none, /^Push/)?.disabled, true)
  await none.unmount()
})

test('while an action runs, both buttons are disabled and the running one says so', async () => {
  const view = await mount(() => (
    <panel.PanelView {...viewProps} busy="restack" current={stack([entry(1, { needsPush: true }), entry(2, { behind: 1 })])} />
  ))
  assert.equal(button(view, /^Restacking/)?.disabled, true)
  assert.equal(button(view, /^Push/)?.disabled, true)
  await view.unmount()
})

test('shows what an action did: restacked, refused, conflict, push failed', async () => {
  const cases: [panel.Outcome, RegExp, RegExp][] = [
    [{ action: 'restack', result: { kind: 'done', moved: ['PROJ-1_2'] } }, /Restacked/, /PROJ-1_2.*Push/],
    [{ action: 'restack', result: { kind: 'done', moved: [] } }, /Already stacked/, /Nothing/],
    [{ action: 'restack', result: { kind: 'refused', reason: 'dirty', detail: 'Commit or stash your changes first.' } }, /Can't restack/, /stash/],
    [{ action: 'restack', result: { kind: 'conflict', detail: 'CONFLICT (content)', redo: { branches: ['PROJ-1_2'], steps: [{ branch: 'PROJ-1_2', onto: 'PROJ-1_1', upstream: 'abc1234' }], current: 'PROJ-1_2' } } }, /Conflict/, /aborted/],
    [{ action: 'push', result: { pushed: [], failed: [{ branch: 'PROJ-1_3', message: 'stale info' }] } }, /Push failed/, /PROJ-1_3.*stale info/]
  ]
  for (const [outcome, title, text] of cases) {
    const view = await mount(() => <panel.PanelView {...viewProps} outcome={outcome} current={stack([entry(1)])} />)
    const callout = view.find({ type: 'Callout', label: title })
    assert.ok(callout, `callout ${title}`)
    assert.match(callout?.text ?? '', text)
    await view.unmount()
  }
})

test('pressing Restack asks the worker, then reloads the stack', async () => {
  let restacks = 0
  let loads = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => (loads++, stack([entry(1), entry(2, { behind: loads > 1 ? 0 : 1 })])),
      'prs.get': () => noPrs,
      'stack.restack': () => (restacks++, { kind: 'done', moved: ['PROJ-1_2'] })
    }
  })
  const view = await mount(panel, { host })
  const before = loads
  await view.press({ type: 'Button', text: /^Restack/ })
  assert.equal(restacks, 1)
  assert.equal(loads, before + 1)
  assert.ok(view.find({ type: 'Callout', label: /Restacked/ }))
  await view.unmount()
})

test('a pushed branch whose local tip moved says it needs a push', async () => {
  const view = await show(stack([entry(1, { needsPush: true }), entry(2, { onOrigin: false, needsPush: true })]))
  assert.match(node(view, 'PROJ-1_1')?.description ?? '', /needs push/)
  assert.ok(!/needs push/.test(node(view, 'PROJ-1_2')?.description ?? ''))
  await view.unmount()
})

test('a failed request shows its error inside the panel instead of breaking it', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2, { behind: 1 })]),
      'prs.get': () => noPrs,
      'stack.restack': () => {
        throw new Error('worker exploded')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  const callout = view.find({ type: 'Callout', label: /Restack failed/ })
  assert.ok(callout, 'error callout')
  assert.match(callout?.text ?? '', /worker exploded/)
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /^Stacked PRs/)
  assert.equal(view.find({ type: 'Button', text: /^Restack/ })?.disabled, false, 'usable again')
  await view.unmount()
})

test('a failed stack read shows the error under the title', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => {
        throw new Error('git missing')
      }
    }
  })
  const view = await mount(panel, { host })
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /^Stacked PRs/)
  assert.match(view.find({ type: 'Callout', label: /Couldn't read the stack/ })?.text ?? '', /git missing/)
  await view.unmount()
})

test('progress posted by the worker shows on its node as the action runs, and clears on the next action', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1, { needsPush: true }), entry(2, { needsPush: true })]),
      'prs.get': () => noPrs,
      'stack.push': () => ({ pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
    }
  })
  const view = await mount(panel, { host })
  await view.post('stack.progress', { branch: 'PROJ-1_1', phase: 'pushed', from: 'aaaaaaa', to: 'bbbbbbb' })
  await view.post('stack.progress', { branch: 'PROJ-1_2', phase: 'pushing', from: 'ccccccc', to: 'ddddddd' })
  assert.match(node(view, 'PROJ-1_1')?.description ?? '', /pushed.*origin aaaaaaa → bbbbbbb/)
  assert.equal(view.find({ type: 'Badge', text: 'pushed' })?.props.tone, 'success')
  assert.match(node(view, 'PROJ-1_2')?.description ?? '', /pushing…/)
  assert.equal(node(view, 'PROJ-1_2')?.border, 'accent')
  await view.press({ type: 'Button', text: /^Push/ })
  assert.ok(!/pushing/.test(node(view, 'PROJ-1_2')?.description ?? ''), 'old progress cleared when the action started')
  await view.unmount()
})

test('when develop moved, Push pushes nothing and offers Update from develop or Push anyway', async () => {
  const pushes: unknown[] = []
  let updates = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1, { needsPush: true }), entry(2, { needsPush: true })]),
      'prs.get': () => noPrs,
      'stack.push': (input: { anyway: boolean }) => {
        pushes.push(input)
        return input.anyway
          ? { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] }
          : { pushed: [], failed: [], staleBase: { branch: 'PROJ-1_1', defaultBranch: 'develop', behind: 3 } }
      },
      'stack.update': () => (updates++, { kind: 'done', moved: ['PROJ-1_1', 'PROJ-1_2'], dropped: [] })
    }
  })
  panel.timing.quietResultMs = 30
  const view = await mount(panel, { host })
  try {
    await view.press({ type: 'Button', text: /^Push/ })
    assert.deepEqual(pushes, [{ key: 'PROJ-1', repo: 'back', anyway: false }])
    const callout = view.find({ type: 'Callout', label: /develop moved: nothing pushed/ })
    assert.equal(callout?.props.tone, 'warning')
    assert.match(callout?.text ?? '', /PROJ-1_1 is 3 commits behind origin\/develop/)
    await new Promise((r) => setTimeout(r, 80))
    await view.settled()
    assert.ok(view.find({ type: 'Callout', label: /develop moved/ }), 'stays until you act on it')

    // Both toolbar and callout offer Update; the callout's is the one inside it.
    const inCallout = view.findAll({ type: 'Button', text: 'Update from develop' }).find((b) => b.path.startsWith(callout!.path))
    assert.equal(inCallout?.props.variant, 'solid')
    await view.press(inCallout!)
    assert.equal(updates, 1)

    await view.press({ type: 'Button', text: /^Push/ })
    await view.press({ type: 'Button', text: 'Push anyway' })
    assert.deepEqual(pushes.at(-1), { key: 'PROJ-1', repo: 'back', anyway: true })
    assert.ok(!view.find({ type: 'Callout' }), 'a push that went through shows nothing, and clears the warning')
  } finally {
    panel.timing.quietResultMs = 8000
    await view.unmount()
  }
})

test('pressing Refresh fetches from origin first', async () => {
  const calls: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => (calls.push('get'), stack([entry(1)])),
      'prs.get': () => noPrs,
      'stack.fetch': () => (calls.push('fetch'), { ok: true })
    }
  })
  const view = await mount(panel, { host })
  calls.length = 0
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.deepEqual(calls, ['fetch', 'get'])
  await view.unmount()
})

test('Refresh shows the stack as checking, as on a first look, until the PRs read after the fetch land', async () => {
  let fetchHeld: { promise: Promise<void>; resolve: () => void } | null = null
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => ({ kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(11, 'develop') } }) as PrsView,
      'stack.fetch': async () => {
        await fetchHeld?.promise
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  assert.ok(view.find({ type: 'Button', text: /PR #11/ }))
  assert.match(view.find({ testId: 'card:PROJ-1_2' })?.text ?? '', /in sync/)

  fetchHeld = deferred()
  const pressing = view.press({ type: 'IconButton', label: 'Refresh' })
  await new Promise((r) => setTimeout(r, 20))
  const checking = () => {
    assert.equal(view.find({ type: 'Button', text: /PR #11/ }), null, 'the PR pill gives way')
    assert.deepEqual(
      view.findAll({ type: 'Spinner' }).map((sp) => sp.label),
      ['Checking PROJ-1_2', 'Checking PROJ-1_1', 'Checking develop'],
      'a spinner on every card'
    )
    assert.ok(!view.find({ testId: 'card:PROJ-1_2' })?.text.includes('in sync'), 'no verdict')
    assert.equal(button(view, /^Loading PRs/)?.disabled, true)
    assert.equal(button(view, /^Update/)?.disabled, true, "Update waits: it would run git beside the fetch")
    assert.match(node(view, 'develop')?.description ?? '', /checking origin…/)
  }
  checking()
  // A terminal change re-reads git, but the PRs wait for the read after the fetch. Not awaited: the
  // panel can't settle until the held fetch does.
  const reread = focus(view, 'ws-1', [{ id: 'term-1' }])
  await new Promise((r) => setTimeout(r, 20))
  checking()

  fetchHeld.resolve()
  await Promise.all([pressing, reread])
  await view.settled()
  assert.ok(view.find({ type: 'Button', text: /PR #11/ }), 'the PRs read after the fetch')
  assert.equal(view.find({ type: 'Spinner' }), null)
  assert.equal(button(view, /^Update/)?.disabled, false, 'Update is back once the fetch is done')
  assert.match(node(view, 'develop')?.description ?? '', /checked/)
  await view.unmount()
})

test("a fetch from a closed panel that ends after it reopens doesn't hold the new one's PRs", async () => {
  const fetchHeld = deferred()
  let held = true
  const requests = {
    'stack.get': () => stack([entry(1)]),
    'prs.get': () => ({ kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(11, 'develop') } }) as PrsView,
    'stack.fetch': async () => {
      if (held) await fetchHeld.promise
      return { ok: true as const }
    }
  }
  const closed = await mount(panel, { host: mockHost({ capabilities: ['workspace:read', 'storage:own'], requests }) })
  void closed.press({ type: 'IconButton', label: 'Refresh' })
  await new Promise((r) => setTimeout(r, 20))
  await closed.unmount()

  held = false
  const reopened = await mount(panel, { host: mockHost({ capabilities: ['workspace:read', 'storage:own'], requests }) })
  fetchHeld.resolve()
  await new Promise((r) => setTimeout(r, 20))
  await reopened.press({ type: 'IconButton', label: 'Refresh' })
  await reopened.settled()
  assert.ok(reopened.find({ type: 'Button', text: /PR #11/ }), 'the PRs read after its own fetch')
  assert.equal(reopened.find({ type: 'IconButton', label: 'Refresh' })?.disabled, false, 'and it stops loading')
  await reopened.unmount()
})

test("a CI poll that lands during Refresh's fetch doesn't bring the old PRs back", async () => {
  panel.timing.ciPollMs = 10
  const pollStarted = deferred()
  const pollHeld = deferred()
  const fetchHeld = deferred()
  let reads = 0
  const prs = (rollup: 'INPROGRESS' | 'SUCCESSFUL'): PrsView => ({
    kind: 'ok',
    byBranch: { 'PROJ-1_2': prInfo(12, 'PROJ-1_1', { ci: { rollup, url: 'https://ci/build' } }) }
  })
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': async () => {
        reads++
        if (reads === 2) {
          pollStarted.resolve()
          await pollHeld.promise
        }
        return prs(reads < 3 ? 'INPROGRESS' : 'SUCCESSFUL')
      },
      'stack.fetch': async () => {
        await fetchHeld.promise
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ type: 'Button', text: 'CI running' }))
    await pollStarted.promise
    const pressing = view.press({ type: 'IconButton', label: 'Refresh' })
    await new Promise((r) => setTimeout(r, 20))
    pollHeld.resolve()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(view.find({ type: 'Button', text: /^CI|^PR #/ }), null, "the poll's answer is dropped")
    assert.ok(view.find({ type: 'Spinner', label: 'Checking PROJ-1_2' }), 'still checking')
    fetchHeld.resolve()
    await pressing
    await view.settled()
    assert.ok(view.find({ type: 'Button', text: 'CI passed' }), 'the read after the fetch')
  } finally {
    panel.timing.ciPollMs = 30_000
    await view.unmount()
  }
})

test('after an action, the PRs stay on screen while they reload; no "Loading PRs" flash', async () => {
  const release = deferred()
  let reloading = false
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': async () => {
        if (reloading) await release.promise
        return { kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(11, 'develop') } } as PrsView
      },
      'stack.update': () => ((reloading = true), { kind: 'done', moved: [], dropped: [] })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Button', text: /PR #11/ }))
  const pressing = view.press({ type: 'Button', text: /^Update/ })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(!view.find({ type: 'Text', text: /Loading PRs/ }), 'no loading line during the reload')
  assert.ok(view.find({ type: 'Button', text: /PR #11/ }), 'PR kept during the reload')
  release.resolve()
  await pressing
  await view.unmount()
})

test('the default branch card says when origin was last checked', async () => {
  const at = Date.now() - 5 * 60_000
  for (const fetchedAt of [null, at]) {
    const view = await mount(() => (
      <panel.PanelView {...viewProps} current={{ ...(stack([entry(1)]) as Extract<StackView, { kind: 'stack' }>), fetchedAt }} />
    ))
    const time = view.find({ type: 'RelativeTime' })
    if (fetchedAt === null) {
      assert.match(node(view, 'develop')?.description ?? '', /not checked yet/)
      assert.ok(!time)
    } else {
      assert.match(node(view, 'develop')?.description ?? '', /checked/)
      assert.equal(time?.props.at, at, 'Orca keeps the time current')
    }
    assert.deepEqual(view.warnings, [])
    await view.unmount()
  }
})

test('while origin is fetched, Update waits with a reason and the base card says it is checking', async () => {
  const view = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} fetching />)
  const update = button(view, /^Update/)
  assert.equal(update?.disabled, true)
  assert.equal(update?.props.tooltip, 'Fetching from origin…')
  assert.match(node(view, 'develop')?.description ?? '', /default branch · checking origin…/)
  assert.equal(view.find({ type: 'RelativeTime' }), null, 'not the time of the last fetch')
  await view.unmount()

  // A Push that found develop moved offers Update too; it waits the same.
  const stale = { action: 'push', result: { pushed: [], failed: [], staleBase: { branch: 'PROJ-1_1', defaultBranch: 'develop', behind: 3 } } } as const
  const held = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} outcome={stale as never} fetching />)
  const callout = held.find({ type: 'Callout', label: /develop moved/ })
  const inCallout = held.findAll({ type: 'Button', text: 'Update from develop' }).find((b) => b.path.startsWith(callout!.path))
  assert.equal(inCallout?.disabled, true)
  await held.unmount()
})

test('the ticket key in the heading links to its Jira ticket when the worker knows where', async () => {
  const linked = await mount(() => (
    <panel.PanelView {...viewProps} current={{ ...(stack([entry(1)]) as Extract<StackView, { kind: 'stack' }>), ticketUrl: 'https://jira.example/browse/PROJ-1' }} />
  ))
  const link = linked.find({ type: 'Link', text: 'PROJ-1' })
  assert.equal(link?.props.href, 'https://jira.example/browse/PROJ-1')
  const heading = linked.find({ type: 'Heading' })!
  assert.ok(link?.path.startsWith(heading.path))
  assert.match(heading.text, /^Stacked PRs · PROJ-1$/, 'a dot sets the key apart from the title')
  assert.equal(linked.find({ type: 'Text', text: '·' })?.props.muted, true)
  const colored = linked.findAll({ type: 'Text' }).find((t) => t.props.tone === 'accent' && link!.path.startsWith(t.path))
  assert.ok(colored, 'the key is drawn in the accent color')
  await linked.unmount()
  const plain = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} />)
  assert.ok(!plain.find({ type: 'Link', text: 'PROJ-1' }))
  assert.ok(plain.find({ type: 'Text', text: 'PROJ-1' }))
  await plain.unmount()
})

test("the repo the stack was read in is a muted line under the heading, with one repo or two", async () => {
  const one = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} />)
  const heading = one.find({ type: 'Heading' })!
  const repoLine = one.find({ type: 'Text', text: 'back' })
  assert.ok(repoLine, 'a one-repo stack names its repo too')
  assert.equal(repoLine.props.muted, true)
  assert.equal(repoLine.props.truncate, true, 'a long repo name truncates instead of wrapping the header')
  assert.ok(!repoLine.path.startsWith(heading.path), 'its own line, not inside the heading')
  assert.match(heading.text, /^Stacked PRs · PROJ-1$/)
  await one.unmount()

  const current = { ...(stack([entry(3)]) as Extract<StackView, { kind: 'stack' }>), repo: 'front', repos: ['back', 'front'] }
  const two = await mount(() => <panel.PanelView {...viewProps} current={current} />)
  const header = two.findAll({ type: 'Text', text: /^(back|front)$/ }).filter((t) => !t.path.includes('repotab:'))
  assert.deepEqual(header.map((t) => t.text), ['front'])
  await two.unmount()
})

const inTwoRepos = (repo: 'back' | 'front', entries: StackEntry[]) =>
  ({ ...(stack(entries) as Extract<StackView, { kind: 'stack' }>), repo, repos: ['back', 'front'] })
const repoTabItems = (view: View) => view.findAll({ type: 'ListItem' }).filter((i) => i.path.includes('repotab:'))

test('a stack in two repos has a tab per repo under the header, with its range and a dot when it needs you', async () => {
  const chosen: string[] = []
  // The chosen repo's tab comes from the stack on screen; the others' from what was read of them.
  const tabs = { back: { range: '_1–_2', attention: false } }
  const current = inTwoRepos('front', [entry(3, { onOrigin: false })])
  const two = await mount(() => <panel.PanelView {...viewProps} current={current} repoTabs={tabs} onChooseRepo={(r: string) => chosen.push(r)} />)
  const items = repoTabItems(two)
  assert.deepEqual(items.map((i) => [i.text, i.props.current]), [['back _1–_2', false], ['front _3 ●', true]])
  const dot = two.find({ type: 'Text', text: ' ●' })
  assert.equal(dot?.props.tone, 'warning')
  assert.ok(dot?.path.includes('repotab:front'))
  assert.ok(drawnAbove(items[0], two.find({ type: 'Button', text: /^Update/ })), 'the tabs sit between the header and the actions')
  await two.press({ type: 'ListItem', text: /^back/ })
  assert.deepEqual(chosen, ['back'])
  await two.unmount()

  const one = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} />)
  assert.deepEqual(repoTabItems(one), [])
  await one.unmount()
})

test('the repo tabs lock while an action runs or Claude Code is resolving, and say why', async () => {
  const current = inTwoRepos('back', [entry(1), entry(2)])
  const busy = await mount(() => <panel.PanelView {...viewProps} current={current} busy="restack" />)
  assert.ok(repoTabItems(busy).every((i) => i.props.disabled))
  assert.ok(busy.find({ type: 'Text', text: /Switching repos waits for Restack/ }))
  await busy.unmount()

  const agent = { terminalId: 't', branches: ['PROJ-1_2'], state: 'working' as const }
  const resolving = await mount(() => <panel.PanelView {...viewProps} current={current} agent={agent} />)
  assert.ok(repoTabItems(resolving).every((i) => i.props.disabled))
  const hint = resolving.find({ type: 'Text', text: /Switching repos waits for Claude Code/ })
  assert.ok(hint)
  assert.ok(drawnAbove(resolving.find({ type: 'Button', text: /^Restack/ }), hint), 'the line sits under the actions')
  assert.ok(drawnAbove(hint, resolving.find({ type: 'Callout' })), 'and above any callout, so it stays by the buttons')
  await resolving.unmount()

  const idle = await mount(() => <panel.PanelView {...viewProps} current={current} />)
  assert.ok(repoTabItems(idle).every((i) => !i.props.disabled))
  assert.ok(!idle.find({ type: 'Text', text: /Switching repos waits/ }))
  assert.ok(idle.find({ type: 'Text', text: ' ' }), 'the line holds its place, so the actions stay put')
  await idle.unmount()
})

test("switching repo tabs keeps the tab you left showing its range while the other repos are read again", async () => {
  let holdBack: (() => void) | null = null
  let backAsked = false
  const backStack = inTwoRepos('back', [entry(1), entry(2)])
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': (input: { repo?: string } | null) => {
        if (input?.repo === 'front') return inTwoRepos('front', [entry(3), entry(4)])
        // Once front is chosen, back is read only for its tab: hold that read to see the tab meanwhile.
        if (input?.repo === 'back' && holdBack === null) {
          backAsked = true
          return new Promise((resolve) => (holdBack = () => resolve(backStack)))
        }
        return backStack
      },
      'prs.get': () => noPrs,
      'stack.fetch': () => ({ ok: true })
    }
  })
  const view = await mount(panel, { host })
  const pressing = view.press({ type: 'ListItem', text: /^front/ })
  for (let i = 0; i < 100 && !backAsked; i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(backAsked, "back's tab is read again")
  assert.deepEqual(repoTabItems(view).map((i) => [i.text, i.props.current]), [['back _1–_2', false], ['front _3–_4', true]])
  holdBack!()
  await pressing
  assert.deepEqual(repoTabItems(view).map((i) => i.text), ['back _1–_2', 'front _3–_4'])
  await view.unmount()
})

test('choosing a repo tab reads that repo, fetches it once, and every action after names it; a focus change follows focus again', async () => {
  const sent: { name: string; input: unknown }[] = []
  const log = <T,>(name: string, answer: (input: { repo?: string } | null) => T) => (input: { repo?: string } | null) => {
    sent.push({ name, input })
    return answer(input)
  }
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': log('stack.get', (input) =>
        input?.repo === 'front' ? inTwoRepos('front', [entry(3), entry(4, { onOrigin: false, needsPush: true })]) : inTwoRepos('back', [entry(1), entry(2)])
      ),
      'prs.get': log('prs.get', () => noPrs),
      'stack.fetch': log('stack.fetch', () => ({ ok: true })),
      'stack.push': log('stack.push', () => ({ pushed: [], failed: [] }))
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(repoTabItems(view).map((i) => [i.text, i.props.current]), [['back _1–_2', true], ['front _3–_4 ●', false]], "the other repo's tab is read too")

  sent.length = 0
  await view.press({ type: 'ListItem', text: /^front/ })
  assert.ok(view.find({ type: 'Text', text: 'front' }), 'the header names the repo shown')
  assert.deepEqual(repoTabItems(view).map((i) => i.props.current), [false, true])
  const byName = (name: string) => sent.filter((c) => c.name === name).map((c) => c.input)
  assert.deepEqual(byName('stack.fetch'), [{ key: 'PROJ-1', repo: 'front' }], 'the first visit to a repo fetches it')
  assert.ok(byName('stack.get').some((i) => JSON.stringify(i) === JSON.stringify({ key: 'PROJ-1', repo: 'front' })))
  assert.ok(byName('prs.get').every((i) => (i as { repo?: string }).repo === 'front'))

  await view.press({ type: 'Button', text: /^Push/ })
  assert.deepEqual(byName('stack.push'), [{ key: 'PROJ-1', repo: 'front', anyway: false }])

  await view.press({ type: 'ListItem', text: /^back/ })
  sent.length = 0
  await view.press({ type: 'ListItem', text: /^front/ })
  assert.deepEqual(byName('stack.fetch'), [], 'a repo already fetched is only re-read')

  sent.length = 0
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.deepEqual(byName('stack.fetch'), [{ key: 'PROJ-1', repo: 'front' }], 'Refresh fetches only the repo shown')

  sent.length = 0
  await focus(view, 'ws-2')
  assert.deepEqual(byName('stack.get')[0], {}, 'another workspace: follow its focus again')
  await view.unmount()
})

test('every result can be dismissed; a "nothing to do" result clears itself, one to act on stays', async () => {
  let moved: string[] = ['PROJ-1_2']
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => noPrs,
      'stack.update': () => ({ kind: 'done', moved, dropped: [] })
    }
  })
  panel.timing.quietResultMs = 30
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Update/ })
  assert.ok(view.find({ type: 'Callout', label: /Updated from develop/ }))
  await new Promise((r) => setTimeout(r, 80))
  await view.settled()
  assert.ok(view.find({ type: 'Callout', label: /Updated from develop/ }), 'a result to act on stays')
  assert.equal(view.find({ type: 'Button', text: 'Dismiss' })?.props.variant, 'outline', 'reads as a button, not text')
  await view.press({ type: 'Button', text: 'Dismiss' })
  assert.ok(!view.find({ type: 'Callout', label: /Updated from develop/ }), 'Dismiss clears it')

  moved = []
  await view.press({ type: 'Button', text: /^Update/ })
  assert.ok(view.find({ type: 'Callout', label: /Already on the latest/ }))
  await new Promise((r) => setTimeout(r, 80))
  await view.settled()
  assert.ok(!view.find({ type: 'Callout', label: /Already on the latest/ }), 'nothing to do: it clears itself')
  panel.timing.quietResultMs = 8000
  await view.unmount()
})

const focus = (view: View, workspaceId: string, terminals: { id: string }[] = []) =>
  view.emit('workspace.changed', { context: { workspaceId, branch: 'PROJ-1_1', displayName: workspaceId, terminals } })

test('the first look at each workspace fetches from origin; later reloads of it do not', async () => {
  const fetches: number[] = []
  let gets = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => (gets++, stack([entry(1)])),
      'prs.get': () => noPrs,
      'stack.fetch': () => (fetches.push(gets), { ok: true })
    }
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  assert.equal(fetches.length, 1, 'first look at ws-1 fetches')
  assert.ok(gets > fetches[0], 'and reads the stack after the fetch')
  await focus(view, 'ws-1', [{ id: 'term-1' }])
  assert.equal(fetches.length, 1, 'a terminal change in the same workspace does not fetch')
  await focus(view, 'ws-2')
  assert.equal(fetches.length, 2, 'first look at ws-2 fetches')
  await focus(view, 'ws-1')
  assert.equal(fetches.length, 2, 'back to ws-1: already fetched')

  await view.setVisible(false)
  await focus(view, 'ws-3')
  assert.equal(fetches.length, 2, 'no fetch while the panel is hidden')
  await view.setVisible(true)
  assert.equal(fetches.length, 3, 'fetches once it is shown')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("a first look at a workspace that isn't on a stack shows the list while origin is fetched, never the stack's layout", async () => {
  // The first focus after the panel loads, then a switch to another workspace.
  for (const earlier of [null, 'ws-0']) {
    let fetchHeld: ReturnType<typeof deferred<void>> | null = null
    const calls: string[] = []
    const host = mockHost({
      capabilities: ['workspace:read', 'storage:own'],
      requests: {
        'stack.get': () => (calls.push('get'), { kind: 'standalone', branch: 'master' }),
        'stack.fetch': async () => {
          calls.push('fetch')
          await fetchHeld?.promise
          return { ok: true }
        },
        'stacks.list': () => (calls.push('list'), { stacks: [summary('A-1')], unmatched: [] }),
        'stacks.status': () => (calls.push('status'), counted({ open: 1 }))
      }
    })
    const view = await mount(panel, { host })
    if (earlier) await focus(view, earlier)
    calls.length = 0
    fetchHeld = deferred()
    const looking = focus(view, 'ws-1')
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(view.find({ testId: 'stack:A-1' }), `the list shows during the fetch (after ${earlier ?? 'load'})`)
    assert.equal(view.find({ type: 'Spinner', label: 'Reading the stack' }), null)
    assert.equal(view.find({ type: 'Button', text: /All stacks/ }), null, 'the list is home: nothing to go back to')
    assert.deepEqual(calls, ['get', 'list', 'status', 'fetch'], 'git first, then the PRs alongside the fetch')
    assert.ok(view.find({ type: 'Badge', text: '1 open' }), 'PR states while origin is fetched')

    fetchHeld.resolve()
    await looking
    await view.settled()
    assert.ok(view.find({ type: 'Badge', text: '1 open' }))
    assert.equal(calls.filter((c) => c === 'status').length, 1, 'each stack read once')
    assert.deepEqual(view.errors, [])
    await view.unmount()
  }
})

test("a first look at a stack's workspace shows its cards while origin is fetched", async () => {
  let fetchHeld: ReturnType<typeof deferred<void>> | null = null
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => ({ kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(11, 'develop') } }) as PrsView,
      'stack.fetch': async () => {
        await fetchHeld?.promise
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-0')
  fetchHeld = deferred()
  const looking = focus(view, 'ws-1')
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(nodes(view).map((n) => n.label), ['PROJ-1_2', 'PROJ-1_1', 'develop'], 'cards, checking')
  assert.equal(view.find({ type: 'Spinner', label: 'Reading the stack' }), null)
  assert.equal(view.find({ type: 'Button', text: /PR #11/ }), null, 'PRs wait for the fetch')

  fetchHeld.resolve()
  await looking
  await view.settled()
  assert.ok(view.find({ type: 'Button', text: /PR #11/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("before the panel knows whether the workspace is on a stack, it shows the title and a spinner, nothing of a stack's", async () => {
  const view = await mount(() => <panel.PanelView {...viewProps} current={null} prs={null} loading deciding onShowList={() => {}} />)
  assert.equal(view.find({ type: 'Heading' })?.text, 'Stacked PRs')
  assert.deepEqual(view.findAll({ type: 'Spinner' }).map((s) => s.label), ['Loading'])
  assert.equal(view.find({ type: 'Button', text: /All stacks/ }), null)
  await view.unmount()
})

test("switching workspaces clears the last workspace's result, progress and fetch error", async () => {
  let offline = true
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => noPrs,
      'stack.fetch': () => (offline ? { ok: false, message: 'Could not resolve host' } : { ok: true }),
      'stack.update': () => ({ kind: 'done', moved: [], dropped: [] })
    }
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  await view.post('stack.progress', { branch: 'PROJ-1_2', phase: 'rebased', from: 'a', to: 'b' })
  await view.press({ type: 'Button', text: /^Update/ })
  assert.ok(view.find({ type: 'Callout', label: /Already on the latest/ }), 'result shows in ws-1')
  assert.ok(view.find({ type: 'Callout', label: /Couldn't fetch/ }), 'fetch error shows in ws-1')
  await focus(view, 'ws-1', [{ id: 'term-1' }])
  assert.ok(view.find({ type: 'Callout', label: /Already on the latest/ }), 'a terminal change keeps it')

  offline = false
  await focus(view, 'ws-2')
  assert.ok(!view.find({ type: 'Callout', label: /Already on the latest/ }))
  assert.ok(!view.find({ type: 'Callout', label: /Couldn't fetch/ }))
  assert.ok(!view.find({ type: 'Badge', text: /rebased/ }), 'no progress carried over')
  await view.unmount()
})

/** A promise to settle from outside: holds a request until the test lets it go. */
function deferred<T = void>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

test('an action that ends after a workspace switch reports nothing into the new one', async () => {
  const started = deferred()
  const result = deferred<unknown>()
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2, { behind: 1 })]),
      'prs.get': () => noPrs,
      'stack.fetch': () => ({ ok: true }),
      'stack.update': () => (started.resolve(), result.promise) as never
    }
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  const pressing = view.press({ type: 'Button', text: /^Update/ })
  await started.promise
  const switching = focus(view, 'ws-2')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(view.find({ type: 'Button', text: /^Restack/ })?.disabled, false, "ws-1's action doesn't pause ws-2")
  result.resolve({ kind: 'done', moved: ['PROJ-1_1'], dropped: [] })
  await Promise.all([pressing, switching])
  await view.settled()
  assert.ok(!view.find({ type: 'Callout', label: /Updated|Restacked|Already/ }))
  assert.equal(view.find({ type: 'Button', text: /^Restack/ })?.disabled, false)
  await view.unmount()
})

test("Update's result and Push arrive together, once git is read, without waiting on the PR host", async () => {
  const prsHeld = deferred()
  let updated = false
  let prsAsked = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => (updated ? stack([entry(1, { needsPush: true })]) : stack([entry(1, { behind: 1 })])),
      'prs.get': async () => {
        if (updated && ++prsAsked === 1) await prsHeld.promise
        return noPrs
      },
      'stack.fetch': () => ({ ok: true }),
      'stack.update': () => ((updated = true), { kind: 'done', moved: ['PROJ-1_1'], dropped: [] }) as never
    }
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  const pressing = view.press({ type: 'Button', text: /^Update/ })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(view.find({ type: 'Callout', label: /Updated/ }), 'the result shows while the PRs are still on their way')
  assert.equal(button(view, /^Push/)?.disabled, false, 'and Push is free at the same moment')
  prsHeld.resolve()
  await pressing
  await view.unmount()
})

test("a stack read that a workspace switch overtook doesn't replace the new workspace's stack", async () => {
  const slowStarted = deferred()
  const fastDone = deferred()
  const gate = deferred()
  let gets = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': async () => {
        gets++
        if (gets === 2) {
          slowStarted.resolve()
          await gate.promise
          return stack([entry(1), entry(2), entry(3)])
        }
        if (gets === 3) fastDone.resolve()
        return stack([entry(1)])
      },
      'prs.get': () => noPrs,
      'stack.fetch': () => ({ ok: true })
    }
  })
  const view = await mount(panel, { host })
  const first = focus(view, 'ws-1')
  await slowStarted.promise
  const second = focus(view, 'ws-2')
  await fastDone.promise
  await new Promise((r) => setTimeout(r, 20))
  gate.resolve()
  await Promise.all([first, second])
  await view.settled()
  assert.equal(nodes(view).length, 2, "ws-2's one-branch stack, not ws-1's three")
  await view.unmount()
})

test('a failed fetch warns but still shows the local stack', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1)]),
      'prs.get': () => noPrs,
      'stack.fetch': () => ({ ok: false, message: 'Could not resolve host' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.match(view.find({ type: 'Callout', label: /Couldn't fetch/ })?.text ?? '', /Could not resolve host/)
  assert.equal(nodes(view).length, 2)
  await view.unmount()
})

test('Update from develop names the default branch, is absent without one, and is disabled while busy', async () => {
  const ready = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} />)
  assert.equal(button(ready, /^Update/)?.text, 'Update from develop')
  assert.equal(button(ready, /^Update/)?.disabled, false)
  await ready.unmount()
  const none = await mount(() => (
    <panel.PanelView
      {...viewProps}
      current={{ ...stack([entry(1, { parent: null, parentReason: 'missing' })]), defaultBranch: null } as StackView}
    />
  ))
  assert.equal(button(none, /^Update/), null, 'no default branch, no card, no button')
  assert.ok(none.findAll({ type: 'Box' }).some((b) => b.props.columns === 2), 'Restack and Push share the row')
  await none.unmount()
  const busy = await mount(() => <panel.PanelView {...viewProps} busy="update" current={stack([entry(1)])} />)
  assert.equal(button(busy, /^Updating/)?.disabled, true)
  await busy.unmount()
})

test('Update from develop is disabled once every branch is merged, by PR or already in develop', async () => {
  const landed = await mount(() => (
    <panel.PanelView {...viewProps} current={stack([entry(1, { inDefault: true, merged: true })])} />
  ))
  assert.equal(button(landed, /^Update/)?.disabled, true, 'in develop, no PRs loaded')
  assert.match(String(button(landed, /^Update/)?.props.tooltip), /nothing left to update/)
  await landed.unmount()

  const squashed: PrsView = { kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(1, 'develop', { state: 'MERGED' }) } }
  const squash = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} prs={squashed} />)
  assert.equal(button(squash, /^Update/)?.disabled, true, 'PR merged, commits not in develop')
  await squash.unmount()

  const declined: PrsView = { kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(1, 'develop', { state: 'DECLINED' }) } }
  const stillUpdatable = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1)])} prs={declined} />)
  assert.equal(button(stillUpdatable, /^Update/)?.disabled, false, 'a declined branch can still move')
  await stillUpdatable.unmount()

  const partly: PrsView = { kind: 'ok', byBranch: { 'PROJ-1_1': prInfo(1, 'develop', { state: 'MERGED' }) } }
  const halfway = await mount(() => (
    <panel.PanelView {...viewProps} current={stack([entry(1, { inDefault: true }), entry(2)])} prs={partly} />
  ))
  assert.equal(button(halfway, /^Update/)?.disabled, false, 'PROJ-1_2 still has to move onto develop')
  await halfway.unmount()
})

test('shows what Update did: moved and dropped, already current, refused', async () => {
  const cases: [panel.Outcome, RegExp, RegExp][] = [
    [{ action: 'update', result: { kind: 'done', moved: ['PROJ-1_2'], dropped: ['PROJ-1_1'] } }, /Updated from develop/, /PROJ-1_2.*PROJ-1_1.*Push/],
    [{ action: 'update', result: { kind: 'done', moved: [], dropped: [] } }, /Already on the latest/, /develop/],
    [{ action: 'update', result: { kind: 'refused', reason: 'squash-merged', detail: 'PROJ-1_1: PR merged…' } }, /Can't update/, /PROJ-1_1/]
  ]
  for (const [outcome, title, text] of cases) {
    const view = await mount(() => <panel.PanelView {...viewProps} outcome={outcome} current={stack([entry(1)])} />)
    const callout = view.find({ type: 'Callout', label: title })
    assert.ok(callout, `callout ${title}`)
    assert.match(callout?.text ?? '', text)
    await view.unmount()
  }
})

test('the Push count leaves out branches already in develop', async () => {
  const view = await mount(() => (
    <panel.PanelView
      {...viewProps}
      current={stack([entry(1, { inDefault: true, onOrigin: false, needsPush: true }), entry(2, { needsPush: true })])}
    />
  ))
  assert.equal(button(view, /^Push/)?.text, 'Push 1 branch')
  await view.unmount()
})

test('a merged branch row is faded: muted name and a plain border', async () => {
  const view = await show(stack([entry(1, { inDefault: true, merged: true, ahead: 0 }), entry(2)]))
  assert.equal(node(view, 'PROJ-1_1')?.border, true)
  assert.equal(view.find({ type: 'Text', text: 'PROJ-1_1' })?.props.muted, true)
  assert.ok(!view.find({ type: 'Text', text: 'PROJ-1_2' })?.props.muted)
  await view.unmount()
})

type AliveAnswer = { alive: boolean; state?: 'working' | 'blocked' | 'waiting' | 'done' }
const conflictHandedOff: RestackResult = {
  kind: 'conflict',
  detail: 'CONFLICT',
  redo: { branches: ['PROJ-1_2'], steps: [{ branch: 'PROJ-1_2', onto: 'PROJ-1_1', upstream: 'abc1234' }], current: 'PROJ-1_2' },
  agent: { terminalId: 'term-9', branches: ['PROJ-1_2'] }
}

/** Plugin storage holding a Claude Code record for ws-1. */
const savedAgent = (record: panel.AgentState) => ({ agents: { 'ws-1': record } })

function agentPanel(
  onStack = () => stack([entry(1), entry(2, { behind: 1 })]),
  onClean = () => true,
  { alive = (): AliveAnswer => ({ alive: true }), restack = (): RestackResult | Promise<RestackResult> => conflictHandedOff } = {}
) {
  const calls: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own', 'agent:read', 'workspace:write', 'agent:launch'],
    requests: {
      'stack.get': () => (calls.push('get'), onStack()),
      'prs.get': () => noPrs,
      'stack.restack': () => restack(),
      'agent.focus': ({ terminalId }: { terminalId: string }) => (calls.push(`focus ${terminalId}`), { focused: true }),
      'agent.close': ({ terminalId }: { terminalId: string }) => (calls.push(`close ${terminalId}`), { closed: true }),
      'agent.alive': () => alive(),
      'repo.clean': () => ({ clean: onClean() })
    }
  })
  return { host, calls }
}

const { agent: _started, ...conflictAborted } = conflictHandedOff as Extract<RestackResult, { kind: 'conflict' }>
const conflictAsked: RestackResult = { ...conflictAborted, claude: 'available' }

test('a conflict Claude Code could resolve offers it with one press, and only starts it then', async () => {
  const asked: unknown[] = []
  const view = await mount(panel, {
    host: mockHost({
      capabilities: ['workspace:read', 'storage:own', 'agent:read', 'workspace:write'],
      requests: {
        'stack.get': () => stack([entry(1), entry(2, { behind: 1 })]),
        'prs.get': () => noPrs,
        'stack.restack': () => conflictAsked,
        'agent.resolve': (input: unknown) => (asked.push(input), conflictHandedOff),
        'agent.alive': () => ({ alive: true }),
        'repo.clean': () => ({ clean: true })
      }
    })
  })
  await view.press({ type: 'Button', text: /^Restack/ })
  const callout = view.find({ type: 'Callout', label: 'Conflict' })
  assert.match(callout?.text ?? '', /aborted; nothing changed/)
  const resolve = button(view, /^Resolve with Claude Code$/)
  assert.ok(resolve?.path.startsWith(callout!.path), 'the offer sits in the conflict callout')
  assert.deepEqual(asked, [], 'nothing started yet')
  await view.press(resolve!)
  assert.deepEqual(asked, [{ key: 'PROJ-1', repo: 'back', action: 'restack' }])
  assert.ok(view.find({ type: 'Callout', label: /Claude Code is resolving/ }), 'then the hand-off, as when it starts on its own')
  await view.unmount()
})

test("without Claude Code installed, a conflict says it could resolve it once it's there; set to never, it says nothing of it", async () => {
  for (const [claude, text] of [
    ['missing', /Install Claude Code/],
    ['off', null]
  ] as const) {
    const view = await mount(panel, {
      host: mockHost({
        capabilities: ['workspace:read', 'storage:own'],
        requests: {
          'stack.get': () => stack([entry(1), entry(2, { behind: 1 })]),
          'prs.get': () => noPrs,
          'stack.restack': () => ({ ...conflictAsked, claude })
        }
      })
    })
    await view.press({ type: 'Button', text: /^Restack/ })
    const callout = view.find({ type: 'Callout', label: 'Conflict' })?.text ?? ''
    if (text) assert.match(callout, text)
    else assert.ok(!/Claude Code/.test(callout), claude)
    assert.equal(button(view, /Resolve with Claude Code/), null, claude)
    await view.unmount()
  }
})

/** Mounts with git checked every few ms, as if Orca had dropped Claude Code's turn end. */
async function mountPolling(host: ReturnType<typeof agentPanel>['host']) {
  panel.timing.agentPollMs = 10
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.post('stack.progress', { branch: 'PROJ-1_2', phase: 'resolving' })
  return view
}
const ticks = async (view: View) => {
  await new Promise((r) => setTimeout(r, 60))
  await view.settled()
}

test('a conflict handed to Claude Code shows a blue callout with the agent icon and a way to its terminal', async () => {
  const { host, calls } = agentPanel()
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.post('stack.progress', { branch: 'PROJ-1_2', phase: 'resolving' })
  const callout = view.find({ type: 'Callout', label: /Claude Code is resolving/ })
  assert.ok(callout)
  assert.equal(callout?.props.icon, 'bot')
  assert.equal(callout?.props.tone, 'accent')
  assert.match(node(view, 'PROJ-1_2')?.description ?? '', /Claude Code resolving/)
  await view.press({ type: 'IconButton', label: 'Open Claude Code for PROJ-1_2' })
  assert.ok(calls.includes('focus term-9'))
  await view.unmount()
})

test('when Claude Code finishes and the stack really moved, the panel reloads and says to check, then Push', async () => {
  let resolved = false
  const { host, calls } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1 })]))
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  const before = calls.filter((c) => c === 'get').length
  resolved = true
  await view.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    paneKey: 'p',
    terminalId: 'term-9',
    state: 'done',
    receivedAt: 1
  })
  assert.equal(calls.filter((c) => c === 'get').length, before + 1)
  assert.ok(view.find({ type: 'Callout', label: /Claude Code finished/ }))
  assert.equal(view.find({ type: 'Callout', label: /Couldn't read the stack/ }), null)
  assert.equal(view.find({ type: 'Callout', label: /Claude Code is resolving/ }), null)
  // Its session stays open at the prompt: the panel offers to look, then to close it.
  await view.press({ type: 'Button', text: 'Open terminal' })
  assert.ok(calls.includes('focus term-9'))
  await view.press({ type: 'Button', text: 'Close Claude Code' })
  assert.ok(calls.includes('close term-9'))
  assert.equal(view.find({ type: 'Callout', label: /Claude Code finished/ }), null, 'closed, so the message goes too')
  await view.unmount()
})

test('when Claude Code stops to ask, the callout turns amber; other agents are ignored', async () => {
  const { host } = agentPanel()
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'x', terminalId: 'other', state: 'waiting', receivedAt: 1 })
  assert.ok(view.find({ type: 'Callout', label: /Claude Code is resolving/ }))
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'waiting', receivedAt: 2 })
  const callout = view.find({ type: 'Callout', label: /Claude Code needs you/ })
  assert.equal(callout?.props.tone, 'warning')
  const go = view.find({ type: 'Button', text: 'Go to Claude Code' })
  assert.equal(go?.props.tone, 'warning')
  assert.equal(go?.props.variant, 'solid')
  await view.unmount()
})

test('while Claude Code works, Restack, Push and Update wait', async () => {
  const view = await mount(() => (
    <panel.PanelView
      {...viewProps}
      agent={{ terminalId: 't', branches: ['PROJ-1_2'], state: 'working' }}
      current={stack([entry(1, { needsPush: true }), entry(2, { behind: 1 })])}
    />
  ))
  for (const label of [/^Restack/, /^Push/, /^Update/]) assert.equal(button(view, label)?.disabled, true, String(label))
  await view.unmount()
})

test('Restack ignores a merged lowest branch: the next branch being behind develop is Update work', async () => {
  const view = await mount(() => (
    <panel.PanelView
      {...viewProps}
      current={stack([
        entry(1, { inDefault: true, merged: true, ahead: 0 }),
        entry(2, { parent: 'develop', parentReason: 'merged-previous', behind: 1 }),
        entry(3)
      ])}
    />
  ))
  assert.equal(button(view, /^Restack/)?.disabled, true)
  await view.unmount()
})

test('when Claude Code stops but the stack did not move, the panel says so and keeps actions paused until dismissed', async () => {
  const { host } = agentPanel()
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'done', receivedAt: 3 })
  const callout = view.find({ type: 'Callout', label: /Claude Code stopped/ })
  assert.equal(callout?.props.tone, 'warning')
  assert.equal(view.find({ type: 'Callout', label: /Claude Code finished/ }), null)
  assert.ok(view.find({ type: 'Button', text: 'Go to Claude Code' }))
  assert.equal(button(view, /^Restack/)?.disabled, true, 'no second agent')
  await view.press({ type: 'Button', text: 'Dismiss' })
  assert.equal(view.find({ type: 'Callout', label: /Claude Code stopped/ }), null)
  assert.equal(button(view, /^Restack/)?.disabled, false)
  await view.unmount()
})

test('a stopped Claude Code can be closed from its callout, which also clears it', async () => {
  const { host, calls } = agentPanel()
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'done', receivedAt: 3 })
  // Dismiss sits on its own row, after the actions, so a narrow panel never cuts it off.
  const parent = (el: { path: string } | null) => el!.path.split('/').slice(0, -1).join('/')
  const dismiss = view.find({ type: 'Button', text: 'Dismiss' })
  const close = view.find({ type: 'Button', text: 'Close Claude Code' })
  assert.notEqual(parent(dismiss), parent(close), 'Dismiss is not in the action row')
  assert.ok(drawnAbove(close, dismiss), 'Dismiss comes last')
  await view.press({ type: 'Button', text: 'Close Claude Code' })
  assert.ok(calls.includes('close term-9'))
  assert.equal(view.find({ type: 'Callout', label: /Claude Code stopped/ }), null)
  assert.equal(button(view, /^Restack/)?.disabled, false)
  await view.unmount()
})

test('a saved agent whose terminal is gone shows as stopped on reload, so it can be dismissed', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own', 'agent:read', 'workspace:write', 'terminal:send'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2, { behind: 1 })]),
      'prs.get': () => noPrs,
      'agent.alive': () => ({ alive: false })
    },
    storage: savedAgent({ terminalId: 'gone', branches: ['PROJ-1_2'], state: 'working' })
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  assert.ok(view.find({ type: 'Callout', label: /Claude Code stopped/ }))
  await view.press({ type: 'Button', text: 'Dismiss' })
  assert.equal(button(view, /^Restack/)?.disabled, false)
  await view.unmount()
})

test('without a word from Orca, a landed rebase on a clean tree frees Push and says to check Claude Code first', async () => {
  let resolved = false
  let clean = false
  const { host } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1, needsPush: resolved })]), () => clean)
  const view = await mountPolling(host)
  try {
    resolved = true
    await ticks(view)
    assert.ok(view.find({ type: 'Callout', label: /Claude Code is resolving/ }), 'uncommitted changes: not yet')

    clean = true
    await ticks(view)
    const callout = view.find({ type: 'Callout', label: /looks restacked/ })
    assert.equal(callout?.props.tone, 'success')
    assert.match(callout?.text ?? '', /check its terminal before you Push/)
    assert.equal(view.find({ type: 'Callout', label: /Claude Code finished/ }), null, "Orca hasn't said it's done")
    assert.equal(button(view, /^Push/)?.disabled, false)
    assert.ok(!/Claude Code resolving/.test(node(view, 'PROJ-1_2')?.description ?? ''), 'its badge goes')
    assert.equal(view.find({ type: 'Button', text: 'Check stack' }), null)
    assert.ok(view.find({ type: 'Button', text: 'Close Claude Code' }))
    assert.ok(view.find({ type: 'Button', text: 'Dismiss' }))

    // Orca catching up later still gets the finished message.
    await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'done', receivedAt: 3 })
    assert.ok(view.find({ type: 'Callout', label: /Claude Code finished/ }))
    assert.equal(view.find({ type: 'Callout', label: /looks restacked/ }), null)
  } finally {
    panel.timing.agentPollMs = 10_000
    await view.unmount()
  }
})

test("a git check that finds the stack not restacked yet changes nothing: it never says Claude Code stopped", async () => {
  const { host } = agentPanel()
  const view = await mountPolling(host)
  try {
    await ticks(view)
    assert.ok(view.find({ type: 'Callout', label: /Claude Code is resolving/ }))
    assert.equal(view.find({ type: 'Callout', label: /stopped/ }), null)
    assert.equal(button(view, /^Push/)?.disabled, true)
  } finally {
    panel.timing.agentPollMs = 10_000
    await view.unmount()
  }
})

test('Check stack never says finished, only Orca does: it names what is left, then says the stack looks restacked', async () => {
  let resolved = false
  let clean = false
  const { host, calls } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1 })]), () => clean)
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  const check = view.find({ type: 'Button', text: 'Check stack' })
  const open = view.find({ type: 'Button', text: 'Open terminal' })
  assert.equal(check?.props.variant, 'outline')
  assert.equal(check?.path.split('/').slice(0, -1).join('/'), open?.path.split('/').slice(0, -1).join('/'), 'beside Open terminal')

  await view.press({ type: 'Button', text: 'Check stack' })
  assert.match(view.find({ type: 'Callout', label: /Claude Code is resolving/ })?.text ?? '', /Not on its parent yet: PROJ-1_2/)

  resolved = true
  await view.press({ type: 'Button', text: 'Check stack' })
  assert.match(
    view.find({ type: 'Callout', label: /Claude Code is resolving/ })?.text ?? '',
    /A rebase or uncommitted changes are still in progress/
  )

  clean = true
  const reads = calls.filter((c) => c === 'get').length
  await view.press({ type: 'Button', text: 'Check stack' })
  assert.ok(calls.filter((c) => c === 'get').length > reads)
  assert.ok(view.find({ type: 'Callout', label: /looks restacked/ }))
  assert.equal(view.find({ type: 'Callout', label: /Claude Code finished/ }), null, 'git cannot tell it is done')
  await view.unmount()
})

test('Refresh while Claude Code works runs the same check; the check is not offered while it asks you something', async () => {
  let resolved = false
  const { host } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1 })]))
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'waiting', receivedAt: 2 })
  assert.equal(view.find({ type: 'Button', text: 'Check stack' }), null)
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'working', receivedAt: 3 })
  resolved = true
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.ok(view.find({ type: 'Callout', label: /looks restacked/ }))
  await view.unmount()
})

test('git moves Claude Code between resolving and restacked both ways, as when it redoes the rebase to fold in fixes', async () => {
  let resolved = false
  let clean = true
  const { host } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1, needsPush: resolved })]), () => clean)
  const view = await mountPolling(host)
  try {
    resolved = true
    await ticks(view)
    assert.ok(view.find({ type: 'Callout', label: /looks restacked/ }))
    assert.equal(button(view, /^Push/)?.disabled, false)

    // Its second rebase (fixups folded in with --autosquash) leaves a rebase in progress.
    clean = false
    await ticks(view)
    assert.ok(view.find({ type: 'Callout', label: /Claude Code is resolving/ }))
    assert.equal(button(view, /^Push/)?.disabled, true, 'no pushing the refs from before the fixups')

    clean = true
    await ticks(view)
    assert.ok(view.find({ type: 'Callout', label: /looks restacked/ }))

    // Orca saying it works doesn't take Push back; only git does.
    await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'working', receivedAt: 4 })
    assert.ok(view.find({ type: 'Callout', label: /looks restacked/ }))
    assert.equal(button(view, /^Push/)?.disabled, false)

    await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'done', receivedAt: 5 })
    const finished = view.find({ type: 'Callout', label: /Claude Code finished/ })
    assert.equal(finished?.props.tone, 'success')
    assert.equal(button(view, /^Push/)?.disabled, false)
    await ticks(view)
    assert.ok(view.find({ type: 'Callout', label: /Claude Code finished/ }), 'the git check leaves finished alone')
  } finally {
    panel.timing.agentPollMs = 10_000
    await view.unmount()
  }
})

test('a stopped Claude Code whose stack has since landed finishes on Check stack', async () => {
  let resolved = false
  const { host } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1 })]))
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Restack/ })
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'done', receivedAt: 3 })
  assert.ok(view.find({ type: 'Callout', label: /Claude Code stopped/ }))
  resolved = true
  await view.press({ type: 'Button', text: 'Check stack' })
  assert.ok(view.find({ type: 'Callout', label: /Claude Code finished/ }))
  await view.unmount()
})

test("Claude Code's callout, finished included, is saved per workspace, so a switch away and back keeps it", async () => {
  let resolved = false
  const { host } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1 })]))
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  await view.press({ type: 'Button', text: /^Restack/ })
  for (const state of ['working', 'done'] as const) {
    resolved = state === 'done'
    await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state, receivedAt: 1 })
    const title = state === 'done' ? /Claude Code finished/ : /Claude Code is resolving/
    assert.ok(view.find({ type: 'Callout', label: title }))
    // A switch clears results, so this fails if finished is a result.
    await focus(view, 'ws-2')
    assert.equal(view.find({ type: 'Callout', label: /Claude Code/ }), null, `ws-2 has none: ${state}`)
    await focus(view, 'ws-1')
    assert.ok(view.find({ type: 'Callout', label: title }), `back in ws-1: ${state}`)
  }
  await view.unmount()
})

test('a saved agent whose terminal is gone but whose rebase landed says so, frees Push, and stays until dismissed', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own', 'agent:read', 'workspace:write', 'terminal:send'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2, { needsPush: true })]),
      'prs.get': () => noPrs,
      'agent.alive': () => ({ alive: false })
    },
    storage: savedAgent({ terminalId: 'gone', branches: ['PROJ-1_2'], state: 'restacked' })
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  const callout = view.find({ type: 'Callout', label: /Claude Code's terminal closed/ })
  assert.equal(callout?.props.tone, 'success')
  assert.equal(button(view, /^Push/)?.disabled, false)
  assert.equal(view.find({ type: 'Button', text: 'Open terminal' }), null, 'nothing left to open')
  assert.equal(view.find({ type: 'Button', text: 'Close Claude Code' }), null, 'nothing left to close')
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.ok(view.find({ type: 'Callout', label: /Claude Code's terminal closed/ }), 'a reload keeps it')
  await view.press({ type: 'Button', text: 'Dismiss' })
  assert.equal(view.find({ type: 'Callout', label: /Claude Code/ }), null)
  assert.deepEqual(host.data().storage.agents, {}, 'dismissed for good')
  await view.unmount()
})

test("Claude Code that finished while another workspace was focused shows as finished on return, from Orca's own state", async () => {
  let resolved = false
  let orcaSays: 'working' | 'done' = 'working'
  const { host } = agentPanel(() => stack([entry(1), entry(2, { behind: resolved ? 0 : 1 })]), () => true, {
    alive: () => ({ alive: true, state: orcaSays })
  })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  await view.press({ type: 'Button', text: /^Restack/ })
  await focus(view, 'ws-2')
  assert.equal(view.find({ type: 'Callout', label: /Claude Code/ }), null, "ws-1's agent isn't ws-2's")
  // Orca's done lands while ws-2 is focused, so the panel never sees it as ws-1's.
  resolved = true
  orcaSays = 'done'
  await view.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p', terminalId: 'term-9', state: 'done', receivedAt: 3 })
  await focus(view, 'ws-1')
  assert.ok(view.find({ type: 'Callout', label: /Claude Code finished/ }))
  await view.unmount()
})

test('a hand-off that lands after a switch away is kept through a panel reload', async () => {
  const started = deferred()
  const result = deferred<RestackResult>()
  const { host } = agentPanel(undefined, undefined, { restack: () => (started.resolve(), result.promise) })
  const view = await mount(panel, { host })
  await focus(view, 'ws-1')
  const pressing = view.press({ type: 'Button', text: /^Restack/ })
  await started.promise
  const switching = focus(view, 'ws-2')
  result.resolve(conflictHandedOff)
  await Promise.all([pressing, switching])
  await view.unmount()
  const again = await mount(panel, { host })
  await focus(again, 'ws-2')
  assert.equal(again.find({ type: 'Callout', label: /Claude Code/ }), null)
  await focus(again, 'ws-1')
  assert.ok(again.find({ type: 'Callout', label: /Claude Code is resolving/ }))
  await again.unmount()
})

test("Update has the toolbar's top row; Restack and Push share the row below; results show above the stack", async () => {
  const view = await mount(() => (
    <panel.PanelView
      {...viewProps}
      current={stack([entry(1), entry(2)])}
      outcome={{ action: 'update', result: { kind: 'done', moved: [], dropped: [] } }}
    />
  ))
  const toolbar = view.find({ type: 'Toolbar' })
  assert.ok(toolbar)
  assert.equal(button(view, /^Update/)?.text, 'Update from develop')
  // Update always has the top row to itself, full width; everything else is a row below it.
  const own = view.findAll({ type: 'Box' }).find((b) => b.props.columns === 1 && b.path.startsWith(toolbar!.path))
  assert.ok(own && button(view, /^Update/)!.path.startsWith(own.path), 'Update sits in a full-width row of its own')
  // findAll skips a box holding boxes, so the toolbar's own container is read from the tree.
  type Node = { type: string; props?: Record<string, unknown>; children?: (Node | string)[] }
  const findNode = (node: Node | string, type: string): Node | null =>
    typeof node === 'string' ? null : node.type === type ? node : (node.children ?? []).reduce<Node | null>((hit, c) => hit ?? findNode(c, type), null)
  const rows = (findNode(view.tree() as Node, 'Toolbar')!.children![0] as Node).props!
  assert.ok(!rows.wrap && rows.direction !== 'row', 'stacked rows, not a wrapping row')
  // Toolbar is a row: the container grows to fill it, then stretches each of its rows across.
  assert.ok(rows.grow, "the toolbar's full width")
  assert.equal(rows.align, 'stretch', 'each row the full width, not the width of its buttons')
  const rest = view.findAll({ type: 'Box' }).find((b) => b.props.columns === 2 && b.path.startsWith(toolbar!.path))
  for (const label of [/^Restack/, /^Push/]) {
    assert.ok(button(view, label)!.path.startsWith(rest!.path), `${label} in the second row`)
  }
  assert.ok(drawnAbove(own, rest), 'Update above Restack and Push')
  const callout = view.find({ type: 'Callout', label: /Already on the latest/ })
  const firstCard = view.find({ testId: 'card:PROJ-1_2' })
  assert.ok(drawnAbove(toolbar, callout), 'toolbar, then the result')
  assert.ok(drawnAbove(callout, firstCard), 'result, then the stack')
  await view.unmount()
})

test('a mistargeted PR row has a Retarget button that fixes it, then reloads the PRs', async () => {
  let fixed = false
  const calls: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2), entry(3)]),
      'prs.get': () => (
        calls.push('prs'),
        { kind: 'ok', byBranch: { 'PROJ-1_3': prInfo(54, fixed ? 'PROJ-1_2' : 'develop') } }
      ),
      'pr.retarget': ({ branch }: { branch: string }) => (
        calls.push(`retarget ${branch}`), (fixed = true), { ok: true, id: 54, destination: 'PROJ-1_2' }
      )
    }
  })
  const view = await mount(panel, { host })
  const retarget = view.find({ type: 'Button', text: 'Retarget → PROJ-1_2' })
  assert.ok(retarget, 'button on the row')
  assert.ok(retarget!.path.startsWith(view.find({ testId: 'card:PROJ-1_3' })!.path))
  await view.press(retarget!)
  assert.ok(calls.includes('retarget PROJ-1_3'))
  assert.match(view.find({ type: 'Callout', label: /Retargeted/ })?.text ?? '', /PR #54 now targets PROJ-1_2/)
  assert.equal(view.find({ type: 'Callout', label: /wrong branch/ }), null, 'warning gone after reload')
  assert.equal(view.find({ type: 'Button', text: /^Retarget/ }), null)
  await view.unmount()
})

test('a failed retarget says why, in red', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => ({ kind: 'ok', byBranch: { 'PROJ-1_2': prInfo(53, 'develop') } }),
      'pr.retarget': () => ({ ok: false, message: 'HTTP 403' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Retarget → PROJ-1_1' })
  const callout = view.find({ type: 'Callout', label: /Retarget failed/ })
  assert.equal(callout?.props.tone, 'danger')
  assert.match(callout?.text ?? '', /HTTP 403/)
  await view.unmount()
})


test('a branch merged into its parent: a callout offers Keep or Undo, Push waits, and each fix reports back', async () => {
  const fixes: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () =>
        stack([
          entry(1, { needsPush: true, originOnly: ['b1b6285 PROJ-1-2'] }),
          entry(2, { onOrigin: false, needsPush: true, mergedInto: 'PROJ-1_1' }),
          entry(3)
        ]),
      'prs.get': () => noPrs,
      'stack.fix': (input: unknown) => (
        fixes.push(input), fixes.length === 1 ? { ok: true, detail: 'PROJ-1_1 now has PROJ-1_2 in it.' } : { ok: false, message: 'HTTP 403' }
      )
    }
  })
  const view = await mount(panel, { host })
  const callout = view.find({ type: 'Callout', label: /PROJ-1_2 was merged into PROJ-1_1/ })
  assert.equal(callout?.props.tone, 'warning')
  assert.match(callout?.text ?? '', /Keep it[\s\S]*Undo it/)
  assert.equal(view.find({ type: 'Button', text: /^Push/ })?.props.disabled, true, 'Push waits for the decision')

  await view.press({ type: 'Button', text: 'Keep in PROJ-1_1' })
  assert.deepEqual(fixes, [{ key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_2', fix: 'keep-merge' }])
  const kept = view.find({ type: 'Callout', label: /Kept the merge/ })
  assert.equal(kept?.props.tone, 'success')
  assert.match(kept?.text ?? '', /PROJ-1_1 now has PROJ-1_2 in it/)

  await view.press({ type: 'Button', text: 'Undo the merge' })
  assert.deepEqual(fixes.at(-1), { key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_2', fix: 'undo-merge' })
  const failed = view.find({ type: 'Callout', label: /Couldn't undo the merge/ })
  assert.equal(failed?.props.tone, 'danger')
  assert.match(failed?.text ?? '', /HTTP 403/)
  await view.unmount()
})

test("when origin has commits a push would drop, Push holds and offers Take origin's or Overwrite", async () => {
  const calls: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1, { needsPush: true }), entry(2, { needsPush: true })]),
      'prs.get': () => noPrs,
      'stack.push': (input: { anyway: boolean; overwrite?: boolean }) => (
        calls.push(['push', input]),
        input.overwrite
          ? { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] }
          : {
              pushed: [],
              failed: [],
              held: [
                { branch: 'PROJ-1_1', commits: ['abc1234 teammate-fix'], canTake: true },
                { branch: 'PROJ-1_2', commits: ['def5678 other'], canTake: false }
              ]
            }
      ),
      'stack.fix': (input: unknown) => (calls.push(['fix', input]), { ok: true, detail: 'PROJ-1_1 now matches origin.' })
    }
  })
  panel.timing.quietResultMs = 30
  const view = await mount(panel, { host })
  try {
    await view.press({ type: 'Button', text: /^Push/ })
    const callout = view.find({ type: 'Callout', label: /Origin has commits you don't: nothing pushed/ })
    assert.equal(callout?.props.tone, 'warning')
    assert.match(callout?.text ?? '', /PROJ-1_1: abc1234 teammate-fix[\s\S]*PROJ-1_2: def5678 other/)
    await new Promise((r) => setTimeout(r, 80))
    await view.settled()
    assert.ok(view.find({ type: 'Callout', label: /nothing pushed/ }), 'stays until you act on it')
    assert.equal(view.find({ type: 'Button', text: "Take origin's PROJ-1_2" }), null, 'only where origin is just ahead')

    await view.press({ type: 'Button', text: "Take origin's PROJ-1_1" })
    assert.deepEqual(calls.at(-1), ['fix', { key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_1', fix: 'take-origin' }])
    assert.match(view.find({ type: 'Callout', label: /Took origin's/ })?.text ?? '', /matches origin/)

    await view.press({ type: 'Button', text: /^Push/ })
    const overwrite = view.find({ type: 'Button', text: 'Overwrite origin' })
    assert.equal(overwrite?.props.tone, 'danger')
    await view.press(overwrite!)
    assert.deepEqual(calls.at(-1), ['push', { key: 'PROJ-1', repo: 'back', anyway: true, overwrite: true }])
    assert.ok(!view.find({ type: 'Callout' }), 'a push that went through shows nothing, and clears the warning')
  } finally {
    panel.timing.quietResultMs = 8000
    await view.unmount()
  }
})

test("a PR merged into its parent that the parent lost: a callout offers Fold, which reports back", async () => {
  const fixes: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2), entry(3)]),
      'prs.get': () => ({
        kind: 'ok',
        byBranch: { 'PROJ-1_2': prInfo(12, 'PROJ-1_1', { state: 'MERGED' }), 'PROJ-1_3': prInfo(13, 'PROJ-1_1') }
      }),
      'stack.fix': (input: unknown) => (fixes.push(input), { ok: true, detail: 'PROJ-1_1 has PROJ-1_2 in it again.' })
    }
  })
  const view = await mount(panel, { host })
  const callout = view.find({ type: 'Callout', label: /PROJ-1_2's PR merged into PROJ-1_1, which doesn't have it/ })
  assert.equal(callout?.props.tone, 'warning')
  assert.match(callout?.text ?? '', /PR #12/)
  assert.equal(view.find({ type: 'Callout', label: /wrong branch/ }), null, "PROJ-1_3's PR is already where Fold leaves it")
  await view.press({ type: 'Button', text: 'Fold into PROJ-1_1' })
  assert.deepEqual(fixes, [{ key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_2', fix: 'fold-merge' }])
  assert.match(view.find({ type: 'Callout', label: /Folded back in/ })?.text ?? '', /has PROJ-1_2 in it again/)
  await view.unmount()
})

test("Push waits while a branch is off its parent or has none, and says why on hover", async () => {
  const behind = await mount(() => (
    <panel.PanelView {...viewProps} current={stack([entry(1, { needsPush: true }), entry(2, { behind: 1, needsPush: true })])} />
  ))
  assert.equal(button(behind, /^Push/)?.props.disabled, true)
  assert.match(String(button(behind, /^Push/)?.props.tooltip), /PROJ-1_2 isn't on PROJ-1_1\. Restack first/)
  await behind.unmount()

  const lost = await mount(() => (
    <panel.PanelView
      {...viewProps}
      current={stack([entry(1, { needsPush: true }), entry(2, { parent: null, parentReason: 'missing', ahead: null, behind: null })])}
    />
  ))
  assert.equal(button(lost, /^Push/)?.props.disabled, true)
  assert.match(String(button(lost, /^Push/)?.props.tooltip), /PROJ-1_2 has no known parent/)
  await lost.unmount()
})

test('a push refused because a branch is off its parent says so and offers Restack', async () => {
  let restacks = 0
  const host = mockHost({ capabilities: ['workspace:read', 'storage:own'] })
  const view = await mount(
    () => (
      <panel.PanelView
        {...viewProps}
        current={stack([entry(1), entry(2, { behind: 1 })])}
        outcome={{ action: 'push', result: { pushed: [], failed: [], notOnParent: ['PROJ-1_2'] } }}
        onRestack={() => {
          restacks++
        }}
      />
    ),
    { host }
  )
  const callout = view.find({ type: 'Callout', label: /Not restacked: nothing pushed/ })
  assert.equal(callout?.props.tone, 'warning')
  assert.match(callout?.text ?? '', /PROJ-1_2/)
  const inCallout = view.findAll({ type: 'Button', text: 'Restack' }).find((b) => b.path.startsWith(callout!.path))
  await view.press(inCallout!)
  assert.equal(restacks, 1)
  await view.unmount()
})

test('Fold says it is working until the worker answers, then reports', async () => {
  let finish: (value: FixResult) => void = () => {}
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2), entry(3)]),
      'prs.get': () => ({ kind: 'ok', byBranch: { 'PROJ-1_2': prInfo(12, 'PROJ-1_1', { state: 'MERGED' }) } }),
      'stack.fix': () => new Promise<FixResult>((resolve) => (finish = resolve))
    }
  })
  const view = await mount(panel, { host })
  const pressed = view.press({ type: 'Button', text: 'Fold into PROJ-1_1' })
  try {
    // Not view.settled(): it would wait for the very request held open here.
    await new Promise((r) => setTimeout(r, 50))
    const working = view.find({ type: 'Button', text: 'Folding…' })
    assert.ok(working, 'the button says it is working')
    assert.equal(working?.props.disabled, true)
  } finally {
    finish({ ok: true, detail: 'done' })
    await pressed
  }
  assert.ok(view.find({ type: 'Callout', label: /Folded back in/ }))
  assert.equal(view.find({ type: 'Button', text: 'Folding…' }), null)
  await view.unmount()
})

// Close out.

const merged = (id: number) => prInfo(id, 'develop', { state: 'MERGED' })
const allMerged: PrsView = { kind: 'ok', byBranch: { 'PROJ-1_1': merged(1), 'PROJ-1_2': merged(2) } }

test('Close out stack… takes Restack and Push’s place once every PR is merged or declined', async () => {
  const done = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1), entry(2)])} prs={allMerged} onCloseOut={() => {}} />)
  assert.ok(button(done, /^Close out stack/), 'offered')
  assert.equal(button(done, /^Close out stack/)?.props.variant, 'outline', 'styled like its siblings')
  assert.equal(button(done, /^Restack/), null)
  assert.equal(button(done, /^Push/), null)
  assert.equal(button(done, /^Update/)?.disabled, true, 'nothing left to update')
  await done.unmount()

  const open: PrsView = { kind: 'ok', byBranch: { ...allMerged.byBranch, 'PROJ-1_2': prInfo(2, 'PROJ-1_1') } }
  const working = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1), entry(2)])} prs={open} onCloseOut={() => {}} />)
  assert.equal(button(working, /^Close out/), null, 'an open PR keeps the stack going')
  assert.ok(button(working, /^Restack/))
  await working.unmount()
})

test("on a stack in several repos, a done repo's Close out waits for the others, and says why", async () => {
  const current = inTwoRepos('back', [entry(1), entry(2)])
  const backDone = { repo: 'back', kind: 'ok' as const, open: 0, merged: 2, declined: 0, none: 0 }
  const frontOpen = { repo: 'front', kind: 'ok' as const, open: 4, merged: 0, declined: 0, none: 1 }
  const waiting = await mount(() => (
    <panel.PanelView {...viewProps} current={current} prs={allMerged} onCloseOut={() => {}} stackStatus={counted({ repos: [backDone, frontOpen] })} />
  ))
  assert.equal(button(waiting, /^Close out stack/)?.disabled, true)
  assert.ok(waiting.find({ type: 'Text', text: 'Waits for front: 4 open PRs, 1 branch without a PR.' }), 'the reason shows, not only on hover')
  assert.equal(button(waiting, /^Restack/), null, 'nothing here to restack or push')
  await waiting.unmount()

  const loading = await mount(() => <panel.PanelView {...viewProps} current={current} prs={allMerged} onCloseOut={() => {}} />)
  assert.equal(button(loading, /^Close out stack/)?.disabled, true)
  assert.ok(loading.find({ type: 'Text', text: "Checking the other repos' PRs…" }))
  await loading.unmount()

  const frontDone = { ...frontOpen, open: 0, none: 0, merged: 5 }
  const ready = await mount(() => (
    <panel.PanelView {...viewProps} current={current} prs={allMerged} onCloseOut={() => {}} stackStatus={counted({ repos: [backDone, frontDone] })} />
  ))
  assert.equal(button(ready, /^Close out stack/)?.disabled, false)
  assert.ok(!ready.find({ type: 'Text', text: /^Waits for|^Checking the other/ }))
  await ready.unmount()
})

test("the stack page reads every repo's PRs only for a stack in several repos", async () => {
  const statusReads: unknown[] = []
  const hostFor = (answer: StackView) =>
    mockHost({
      capabilities: ['workspace:read', 'storage:own'],
      requests: {
        'stack.get': () => answer,
        'prs.get': () => allMerged,
        'stacks.status': (input: unknown) => (statusReads.push(input), counted({ merged: 2, repos: [] }))
      }
    })
  const one = await mount(panel, { host: hostFor(stack([entry(1), entry(2)])) })
  assert.deepEqual(statusReads, [])
  await one.unmount()
  const two = await mount(panel, { host: hostFor(inTwoRepos('back', [entry(1), entry(2)])) })
  assert.deepEqual(statusReads, [{ key: 'PROJ-1' }])
  await two.unmount()
})

const notMineAuthors: StackAuthors = { mine: 0, others: [{ name: 'Dana Reyes', commits: 3 }] }
const sharedCurrent = { ...(stack([entry(1), entry(2)]) as Extract<StackView, { kind: 'stack' }>), authors: sharedAuthors }

test("Close out isn't offered on a stack that isn't yours, and waits for a claim on a shared one", async () => {
  const theirs = await mount(() => (
    <panel.PanelView {...viewProps} current={{ ...sharedCurrent, authors: notMineAuthors }} prs={allMerged} onCloseOut={() => {}} />
  ))
  assert.equal(button(theirs, /Close out/), null)
  await theirs.unmount()

  const shared = await mount(() => <panel.PanelView {...viewProps} current={sharedCurrent} prs={allMerged} onCloseOut={() => {}} />)
  assert.equal(button(shared, /Close out/)?.disabled, true)
  assert.equal(button(shared, /Close out/)?.props.tooltip, 'Claim it as yours to close it out.')
  await shared.unmount()

  const claimed = await mount(() => (
    <panel.PanelView {...viewProps} current={sharedCurrent} prs={allMerged} claims={{ 'PROJ-1': 'mine' }} onCloseOut={() => {}} />
  ))
  assert.equal(button(claimed, /Close out/)?.disabled, false)
  await claimed.unmount()
})

test("Push asks first on a stack that isn't yours; Cancel sends nothing, Push anyway pushes", async () => {
  for (const [authors, says] of [
    [notMineAuthors, /^PROJ-1 is Dana Reyes's\. Push rewrites their branches on origin, and the open PRs pick that up\.$/],
    [sharedAuthors, /^PROJ-1 isn't only yours: Dana Reyes wrote commits on it\. Push rewrites its branches on origin, and the open PRs pick that up\.$/]
  ] as const) {
    const pushes: unknown[] = []
    const host = mockHost({
      capabilities: ['workspace:read', 'storage:own'],
      requests: {
        'stack.get': () => ({ ...stack([entry(1, { needsPush: true }), entry(2, { needsPush: true })]), authors }),
        'prs.get': () => noPrs,
        'stack.push': (input: unknown) => (pushes.push(input), { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
      }
    })
    const view = await mount(panel, { host })
    await view.press({ type: 'Button', text: /^Push/ })
    assert.match(view.find({ type: 'Callout', label: /Push to someone else's branches\?/ })?.text ?? '', /Push rewrites/)
    assert.ok(view.find({ type: 'Text', text: says }))
    assert.deepEqual(pushes, [])
    await view.press({ type: 'Button', text: 'Cancel' })
    assert.ok(!view.find({ type: 'Callout', label: /Push to someone else's branches\?/ }))
    assert.deepEqual(pushes, [])
    await view.press({ type: 'Button', text: /^Push/ })
    await view.press({ type: 'Button', text: 'Push anyway' })
    assert.deepEqual(pushes, [{ key: 'PROJ-1', repo: 'back', anyway: false }])
    assert.ok(!view.find({ type: 'Callout', label: /Push to someone else's branches\?/ }))
    await view.unmount()
  }
})

test('Push on your own stack, or a shared one claimed as yours, pushes at once', async () => {
  const pushes: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    storage: { claims: { 'PROJ-1': 'mine' } },
    requests: {
      'stack.get': () => ({ ...stack([entry(1, { needsPush: true }), entry(2, { needsPush: true })]), authors: sharedAuthors }),
      'prs.get': () => noPrs,
      'stack.push': (input: unknown) => (pushes.push(input), { pushed: ['PROJ-1_1', 'PROJ-1_2'], failed: [] })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Push/ })
  assert.deepEqual(pushes, [{ key: 'PROJ-1', repo: 'back', anyway: false }])
  await view.unmount()
})

test("a stack in two repos gets a line per repo on its card, each with its own pills; the key row keeps only ready to close out", async () => {
  const twoRepoSummary = summary('APP-67', {
    repos: ['catalog', 'dashboard'],
    perRepo: [
      { repo: 'catalog', branches: 1, unpushed: 0, workspaces: 1 },
      { repo: 'dashboard', branches: 4, unpushed: 4, workspaces: 1 }
    ]
  })
  const status = counted({
    open: 1,
    none: 4,
    repos: [
      { repo: 'catalog', kind: 'ok', open: 1, merged: 0, declined: 0, none: 0 },
      { repo: 'dashboard', kind: 'ok', open: 0, merged: 0, declined: 0, none: 4 }
    ]
  })
  const { view } = await showList({ kind: 'standalone', branch: 'develop' }, [twoRepoSummary], { 'APP-67': status })
  // Each line is the repo's name and counts, then its pills: the keyed line's two Boxes.
  const line = (repo: string) => view.findAll({ type: 'Box' }).filter((b) => b.path.includes(`repoline:${repo}/`)).map((b) => b.text)
  assert.deepEqual(line('catalog'), ['catalog 1 branch', '1 open'])
  assert.deepEqual(line('dashboard'), ['dashboard 4 branches · 4 not pushed', '4 without PRs'])
  const name = view.find({ type: 'Text', text: 'dashboard' })
  assert.equal(name?.props.truncate, true)
  assert.equal(view.find({ type: 'Text', text: ' · 4 not pushed' })?.props.tone, 'warning')
  const badges = view.findAll({ type: 'Badge' })
  assert.ok(badges.every((b) => b.path.includes('repoline:')), 'no totals on the key row')
  assert.ok(!view.find({ type: 'Text', text: /2 repos/ }), 'the lines replace the "2 repos" summary')
  await view.unmount()

  const done = counted({
    merged: 5,
    repos: [
      { repo: 'catalog', kind: 'ok', open: 0, merged: 1, declined: 0, none: 0 },
      { repo: 'dashboard', kind: 'ok', open: 0, merged: 4, declined: 0, none: 0 }
    ]
  })
  const ready = await showList({ kind: 'standalone', branch: 'develop' }, [twoRepoSummary], { 'APP-67': done })
  const pill = ready.view.find({ type: 'Badge', text: 'ready to close out' })
  assert.ok(pill && !pill.path.includes('repoline:'), 'ready to close out is the whole stack\'s, on its key row')
  await ready.view.unmount()
})

test("the list never calls a stack that isn't yours ready to close out", async () => {
  const { view } = await showList(
    { kind: 'standalone', branch: 'develop' },
    [summary('NOT-1', { authors: notMineAuthors })],
    { 'NOT-1': counted({ merged: 2 }) }
  )
  assert.ok(!view.find({ type: 'Badge', text: 'ready to close out' }))
  assert.ok(view.find({ type: 'Badge', text: '2 merged' }))
  await view.unmount()
})

/**
 * A Close out row by its key: each text in it, in drawn order, joined by spaces; the ring's comes first
 * (✓, ! or –; none while waiting or running). Every element in the row carries `row:<key>` in its path.
 */
const closeRow = (view: View, key: string) =>
  view
    .findAll({ type: 'Text' })
    .filter((t) => t.path.includes(`row:${key}/`))
    .map((t) => t.text)
    .join(' ')

const closeOutPlan = {
  kind: 'plan' as const,
  key: 'PROJ-1',
  workspaces: [
    { id: 'w2', path: '/wt/2', folder: '/wt/2', branch: 'PROJ-1_2', repo: 'back', main: false, dirty: true, action: 'complete' as const }
  ],
  releases: [
    { repo: 'back', branch: 'PROJ-1_2', path: '/wt/2', main: false, action: 'keep' as const, reason: 'uncommitted' as const }
  ] as ReleasePlan[],
  branches: [
    {
      repo: 'back',
      branch: 'PROJ-1_1',
      pr: { id: 1, state: 'MERGED' as const, host: 'Bitbucket' as const },
      local: { action: 'delete' as const, tip: 'a' },
      origin: { action: 'gone' as const }
    },
    {
      repo: 'back',
      branch: 'PROJ-1_2',
      pr: { id: 2, state: 'MERGED' as const, host: 'Bitbucket' as const },
      local: { action: 'keep' as const, reason: 'uncommitted' as const },
      origin: { action: 'delete' as const, tip: 'b' }
    }
  ]
}

async function closeOutPanel(check: () => unknown) {
  const asked: string[] = []
  const requests: Record<string, (input: unknown) => unknown> = {
    'stack.get': () => stack([entry(1), entry(2)]),
    'prs.get': () => allMerged,
    'closeout.check': check
  }
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: Object.fromEntries(Object.entries(requests).map(([name, answer]) => [name, (input: unknown) => (asked.push(name), answer(input))]))
  })
  const view = await mount(panel, { host })
  return { view, asked }
}

test('Close out opens in place of the stack, checks first, then reviews each step; Back changes nothing', async () => {
  const { view, asked } = await closeOutPanel(() => ({ view: closeOutPlan, steps: [], cli: true }))
  await view.press({ type: 'Button', text: /^Close out stack/ })
  assert.deepEqual(view.errors, [])
  assert.equal(nodes(view).length, 0, 'the stack cards are replaced')
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /Close out.*PROJ-1/)
  const ready = view.find({ type: 'Card' })
  assert.match(ready?.text ?? '', /1 workspace to mark Completed, then 1 local and 1 origin branch to delete\. 1 branch keeps a copy/)
  assert.equal(view.find({ type: 'Text', text: /^Across 1 repo/ })?.props.tone, 'warning', 'a kept branch tints the summary')
  assert.ok(view.find({ type: 'Text', text: 'Mark workspaces Completed' }))
  assert.ok(view.find({ type: 'Text', text: 'Move checkouts off their branches' }))
  assert.match(closeRow(view, 'release:back:/wt/2'), /^–.*stays on PROJ-1_2/)
  assert.ok(view.find({ type: 'Text', text: 'Clean up branches' }))
  assert.match(closeRow(view, 'ws:w2'), /^PROJ-1_2.*back.*uncommitted/, 'waiting: an empty ring, then the branch')
  assert.ok(view.find({ type: 'Text', text: 'local to delete · origin already closed' }))
  assert.equal(view.find({ type: 'Text', text: /of \d+ (done|moved|deleted)$/ }), null, 'no counts before it runs')
  assert.ok(view.find({ type: 'Text', text: /commit or stash them/ }))
  assert.equal(button(view, /^Close out$/)?.disabled, false, 'ready to run')

  await view.press({ type: 'Button', text: /^← Back to stack/ })
  assert.ok(nodes(view).length > 0, 'the stack is back')
  assert.ok(button(view, /^Close out stack/))
  assert.deepEqual([...new Set(asked)].sort(), ['closeout.check', 'prs.get', 'stack.get'], 'only reads')
  await view.unmount()
})

test("Forget on this machine: offered on a stack that isn't yours, removes its workspaces by default, deletes local copies only, then drops the claim", async () => {
  const forgetPlan = {
    kind: 'plan' as const,
    mode: 'forget' as const,
    key: 'PROJ-1',
    workspaces: [],
    releases: [{ repo: 'back', branch: 'PROJ-1_1', path: '/wt/1', main: false, action: 'release' as const, to: 'origin/develop' }],
    branches: [{ repo: 'back', branch: 'PROJ-1_1', pr: null, local: { action: 'delete' as const, tip: 'a' }, origin: { action: 'skip' as const } }]
  }
  const sent: { name: string; input: unknown }[] = []
  const record =
    <T,>(name: string, answer: T) =>
    (input: unknown): T => (sent.push({ name, input }), answer)
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    storage: { claims: { 'PROJ-1': 'not-mine', 'OTHER-1': 'mine' } },
    requests: {
      'stack.get': () => ({ ...stack([entry(1), entry(2)]), authors: sharedAuthors }),
      'prs.get': () => noPrs,
      'closeout.check': record('closeout.check', { view: forgetPlan, steps: [], cli: true }),
      'closeout.release': record('closeout.release', { ok: true }),
      'closeout.delete': record('closeout.delete', { ok: true, restore: 'git branch PROJ-1_1 a' }),
      'stacks.list': () => ({ stacks: [], unmatched: [] })
    }
  })
  const view = await mount(panel, { host })
  assert.equal(button(view, /^Close out/), null)
  await view.press({ type: 'Button', text: /^Forget on this machine/ })
  assert.deepEqual(sent[0], { name: 'closeout.check', input: { key: 'PROJ-1', mode: 'forget' } })
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /Forget.*PROJ-1/)
  assert.equal(view.find({ type: 'Text', text: 'Mark workspaces Completed' }), null, 'nothing is marked Completed')
  assert.ok(view.find({ type: 'Text', text: 'Delete local branches' }))
  assert.equal(view.find({ type: 'Checkbox' })?.props.checked, true, 'workspaces are removed unless unticked')
  await view.press({ type: 'Button', text: /^Forget$/ })
  assert.deepEqual(
    sent.slice(1).map((s) => s.input),
    [
      { key: 'PROJ-1', repo: 'back', path: '/wt/1', how: 'remove', mode: 'forget' },
      { key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_1', side: 'local', tip: 'a', optIn: false, mode: 'forget' }
    ]
  )
  assert.deepEqual(host.data().storage.claims, { 'OTHER-1': 'mine' }, 'the stack is gone, so is its claim')
  await view.unmount()
})

test('Close out holds the stack by its key: the workspace leaving its branch mid-run keeps the panel on it', async () => {
  const reads: (string | null)[] = []
  let onStack = true
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': (input: { key?: string } | null) => {
        reads.push(input?.key ?? null)
        return input?.key || onStack ? stack([entry(1), entry(2)]) : { kind: 'standalone', branch: '' }
      },
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: closeOutPlan, steps: [], cli: true }),
      'stacks.list': () => ({ stacks: [], unmatched: [] })
    }
  })
  const view = await mount(panel, { host })
  const context = (branch: string) => ({ context: { workspaceId: 'ws-1', branch, displayName: 'x', terminals: [] } })
  await view.emit('workspace.changed', context('PROJ-1_2'))
  await view.press({ type: 'Button', text: /^Close out stack/ })
  onStack = false
  await view.emit('workspace.changed', context(''))
  assert.equal(reads.at(-1), 'PROJ-1', 'reads the stack by its key, not the focus')
  assert.ok(view.find({ type: 'Card' }), 'Close out stays up')
  await view.press({ type: 'Button', text: /^← Back to stack/ })
  assert.match(view.find({ type: 'Heading' })?.text ?? '', /PROJ-1/, 'back on the stack, not the list')
  await view.unmount()
})

test("Close out says when it can't run yet, which checks failed, and when the check itself failed", async () => {
  const notYet = await closeOutPanel(() => ({
    view: { kind: 'not-offered', reason: 'unfinished', branches: ['PROJ-1_9'] },
    steps: [
      { id: 'fetch:front', label: 'Fetch front', state: 'failed', message: 'no network. Planned as of its last fetch.' },
      { id: 'prs', label: 'Read PRs from Bitbucket', state: 'done' }
    ]
  }))
  await notYet.view.press({ type: 'Button', text: /^Close out stack/ })
  assert.match(notYet.view.find({ type: 'Callout', label: /Can't close out yet/ })?.text ?? '', /PROJ-1_9/)
  const failed = notYet.view.find({ type: 'Callout', label: /A check failed/ })
  assert.match(failed?.text ?? '', /Fetch front.*no network\. Planned as of its last fetch.*Read PRs from Bitbucket/)
  assert.equal(button(notYet.view, /^Close out$/), null, 'nothing to run')
  await notYet.view.unmount()

  let calls = 0
  const failing = await closeOutPanel(() => {
    calls++
    if (calls === 1) throw new Error('worker exploded')
    return { view: closeOutPlan, steps: [], cli: true }
  })
  await failing.view.press({ type: 'Button', text: /^Close out stack/ })
  assert.match(failing.view.find({ type: 'Callout', label: /Couldn't check/ })?.text ?? '', /worker exploded/)
  await failing.view.press({ type: 'Button', text: /^Check again/ })
  assert.ok(failing.view.find({ type: 'Card' }))
  await failing.view.unmount()
})

test("Close out's wait names the host's word for a PR closed unmerged", async () => {
  for (const [host, word] of [
    ['Bitbucket', /merged or declined\./],
    ['GitHub', /merged or closed\./]
  ] as const) {
    const panel = await closeOutPanel(() => ({ view: { kind: 'not-offered', reason: 'unfinished', branches: ['PROJ-1_9'], host }, steps: [] }))
    await panel.view.press({ type: 'Button', text: /^Close out stack/ })
    assert.match(panel.view.find({ type: 'Callout', label: /Can't close out yet/ })?.text ?? '', word, host)
    await panel.view.unmount()
  }
})

test('a local copy kept for commits the PR did not merge can be deleted anyway once Close out has run, after a confirm', async () => {
  const plan = {
    ...closeOutPlan,
    workspaces: [],
    releases: [],
    branches: [
      { ...closeOutPlan.branches[0], branch: 'PROJ-1_1', local: { action: 'keep' as const, reason: 'not-in-pr' as const, commits: 2, tip: 'c' } },
      { ...closeOutPlan.branches[0], branch: 'PROJ-1_2', pr: { ...closeOutPlan.branches[0].pr, id: 2 } }
    ]
  }
  const deleted: DeleteCopy[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: plan, steps: [], cli: true }),
      'closeout.delete': (input: DeleteCopy) => (deleted.push(input), { ok: true, restore: `git branch ${input.branch} ${input.tip}` })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  assert.match(closeRow(view, 'branch:back:PROJ-1_1'), /has 2 commits the PR didn't merge/)
  assert.equal(button(view, /^Delete anyway$/), null, 'not before the run')
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.deepEqual(deleted.map((d) => d.branch), ['PROJ-1_2'], 'the run deletes only what it planned')

  const anyway = button(view, /^Delete anyway$/)
  assert.match(String(anyway?.props.tooltip), /^2 commits on PROJ-1_1 aren't in the default branch\./)
  await view.press({ type: 'Button', text: /^Delete anyway$/ })
  assert.ok(button(view, /^Delete PROJ-1_1 and its 2 commits$/), 'asks first')
  await view.press({ type: 'Button', text: /^Cancel$/ })
  assert.equal(deleted.length, 1, 'cancel deletes nothing')
  await view.press({ type: 'Button', text: /^Delete anyway$/ })
  await view.press({ type: 'Button', text: /^Delete PROJ-1_1 and its 2 commits$/ })
  assert.deepEqual(deleted[1], { key: 'PROJ-1', repo: 'back', branch: 'PROJ-1_1', side: 'local', tip: 'c', optIn: false, anyway: true })
  assert.match(closeRow(view, 'branch:back:PROJ-1_1'), /local deleted/)
  assert.equal(button(view, /^Delete anyway$/), null, 'done')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

const twoWorkspaces = {
  ...closeOutPlan,
  workspaces: [
    { id: 'w1', path: '/wt/1', folder: '/wt/1', branch: 'PROJ-1_1', repo: 'back', main: false, dirty: false, action: 'complete' as const },
    { id: 'm', path: '/repo', folder: '/repo', branch: 'PROJ-1_2', repo: 'back', main: true, dirty: false, action: 'skip' as const, reason: 'main-folder' as const },
    { id: 'w3', path: '/wt/3', folder: '/wt/3', branch: 'PROJ-1_3', repo: 'front', main: false, dirty: false, action: 'complete' as const }
  ],
  releases: [
    { repo: 'back', branch: 'PROJ-1_1', path: '/wt/1', main: false, action: 'release', to: 'origin/develop' },
    { repo: 'back', branch: 'PROJ-1_2', path: '/repo', main: true, action: 'keep', reason: 'uncommitted' }
  ] as ReleasePlan[]
}

async function runPanel(
  complete: (path: string) => CliResult,
  remove: (input: DeleteCopy) => DeleteResult = () => ({ ok: true, restore: null }),
  release: (path: string) => CliResult = () => ({ ok: true })
) {
  const completed: string[] = []
  const deleted: string[] = []
  const released: string[] = []
  const hows: string[] = []
  const order: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: twoWorkspaces, steps: [], cli: true }),
      'closeout.complete': ({ path }: { path: string }) => (completed.push(path), order.push('complete'), complete(path)),
      'closeout.release': ({ path, how }: { path: string; how: string }) => (released.push(path), hows.push(how), order.push('release'), release(path)),
      'closeout.delete': (input: DeleteCopy) => (deleted.push(`${input.branch}:${input.side}`), order.push('delete'), remove(input))
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  return { view, completed, deleted, released, hows, order }
}

test('Close out marks each workspace Completed, skipping main folders, moves checkouts off their branches, then deletes what the review said', async () => {
  const { view, completed, deleted, released, order } = await runPanel(() => ({ ok: true }))
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.deepEqual(completed, ['/wt/1', '/wt/3'])
  assert.deepEqual(released, ['/wt/1'], 'only the checkout planned to move')
  assert.deepEqual([...new Set(order)], ['complete', 'release', 'delete'], 'in that order')
  assert.match(closeRow(view, 'release:back:/wt/1'), /^✓ 1 PROJ-1_1 → origin\/develop$/)
  assert.ok(view.find({ type: 'Text', text: '· 2 done' }), 'step 1 finished cleanly: folded to one line')
  assert.equal(closeRow(view, 'ws:w1'), '', 'its rows are out of view')
  await view.press({ type: 'IconButton', label: 'Show Mark workspaces Completed' })
  assert.match(closeRow(view, 'ws:w1'), /^✓/)
  assert.match(closeRow(view, 'ws:w3'), /^✓/)
  assert.match(closeRow(view, 'ws:m'), /^–.*not marked Completed/)
  assert.ok(view.find({ type: 'Text', text: '1 of 1 moved' }), 'step 2 kept a checkout, so it stays open with its count')
  assert.ok(view.find({ type: 'Text', text: '2 of 2 deleted' }))
  assert.equal(view.findAll({ type: 'Badge', text: /^[123]$/ }).length, 0, 'every step number turned to ✓')
  assert.deepEqual(deleted, ['PROJ-1_1:local', 'PROJ-1_2:origin'], 'only copies marked to delete; the kept and gone ones are left')
  assert.match(view.find({ type: 'Callout', label: /PROJ-1 closed out/ })?.text ?? '', /2 workspaces marked Completed, 1 checkout moved off its branch, 1 local and 1 origin branch deleted\. 1 branch keeps a copy/)
  assert.equal(view.find({ type: 'Card' }), null)
  assert.equal(button(view, /^Close out$/), null, 'nothing left to run')
  assert.ok(button(view, /^← Back to stack$/), 'a branch was kept, so the stack is still there')
  await view.press({ type: 'Button', text: /^← Back to stack$/ })
  assert.ok(nodes(view).length > 0)
  await view.unmount()
})

test('ticking Remove these workspaces removes each one instead of detaching it, and says so before and after', async () => {
  const { view, released, hows } = await runPanel(() => ({ ok: true }))
  const box = () => view.find({ type: 'Checkbox', label: /Remove these workspaces/ })
  assert.equal(box()?.props.checked, false, 'off until ticked')
  await view.toggle({ type: 'Checkbox', label: /Remove these workspaces/ })
  assert.match(view.find({ type: 'Card' })?.text ?? '', /1 workspace to remove/)
  assert.match(closeRow(view, 'release:back:/wt/1'), /PROJ-1_1: removed after its archive script/)
  assert.ok(view.find({ type: 'Text', text: /each workspace is removed after the repo's archive script runs/ }))
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.deepEqual([released, hows], [['/wt/1'], ['remove']])
  assert.match(view.find({ type: 'Callout', label: /PROJ-1 closed out/ })?.text ?? '', /2 workspaces marked Completed, 1 workspace removed, 1 local and 1 origin branch deleted\./)
  assert.equal(box(), null, 'gone with the run card once it ran')
  await view.unmount()
})

test('with the orca CLI setting off, Close out has no Completed step or Remove, says where to turn them on, and only detaches', async () => {
  const sent: string[] = []
  const hows: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: { ...twoWorkspaces, workspaces: [] }, steps: [], cli: false }),
      'closeout.complete': () => (sent.push('complete'), { ok: true }),
      'closeout.release': ({ how }: { how: string }) => (hows.push(how), { ok: true }),
      'closeout.delete': () => ({ ok: true, restore: null })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  assert.equal(view.find({ type: 'Text', text: 'Mark workspaces Completed' }), null)
  assert.equal(view.find({ type: 'Checkbox', label: /Remove these workspaces/ }), null)
  assert.ok(
    view.find({ type: 'Text', text: /^Marking workspaces Completed and removing them is off.*Settings, under Stacked PRs\.$/ }),
    'says where to turn them on'
  )
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.deepEqual([sent, hows], [[], ['detach']])
  await view.unmount()
})

test('with the orca CLI setting off, Close out counts its steps from the move', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: { ...twoWorkspaces, workspaces: [] }, steps: [], cli: false }),
      'closeout.release': () => ({ ok: false, message: 'it moved' }),
      'closeout.delete': () => ({ ok: true, restore: null })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.ok(view.find({ type: 'Callout', label: 'Stopped on step 1' }))
  await view.unmount()
})

test('with the orca CLI setting off, Forget detaches workspaces instead of removing them', async () => {
  const forgetPlan = {
    kind: 'plan' as const,
    mode: 'forget' as const,
    key: 'PROJ-1',
    workspaces: [],
    releases: [{ repo: 'back', branch: 'PROJ-1_1', path: '/wt/1', main: false, action: 'release' as const, to: 'origin/develop' }],
    branches: [{ repo: 'back', branch: 'PROJ-1_1', pr: null, local: { action: 'delete' as const, tip: 'a' }, origin: { action: 'skip' as const } }]
  }
  const hows: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    storage: { claims: { 'PROJ-1': 'not-mine' } },
    requests: {
      'stack.get': () => ({ ...stack([entry(1), entry(2)]), authors: sharedAuthors }),
      'prs.get': () => noPrs,
      'closeout.check': () => ({ view: forgetPlan, steps: [], cli: false }),
      'closeout.release': ({ how }: { how: string }) => (hows.push(how), { ok: true }),
      'closeout.delete': () => ({ ok: true, restore: 'git branch PROJ-1_1 a' }),
      'stacks.list': () => ({ stacks: [], unmatched: [] })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Forget on this machine/ })
  assert.equal(view.find({ type: 'Checkbox' }), null)
  assert.ok(view.find({ type: 'Text', text: /^Removing workspaces is off.*Settings, under Stacked PRs\.$/ }))
  await view.press({ type: 'Button', text: /^Forget$/ })
  assert.deepEqual(hows, ['detach'])
  await view.unmount()
})

test("a failing archive script stops the run on that workspace; unticking and retrying detaches it instead", async () => {
  const failing = { ok: false as const, message: 'Archive hook failed for worktree: /wt/1 — exited 7. db still attached' }
  let first = true
  const { view, hows } = await runPanel(
    () => ({ ok: true }),
    undefined,
    () => (first ? ((first = false), failing) : { ok: true })
  )
  await view.toggle({ type: 'Checkbox', label: /Remove these workspaces/ })
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.match(view.find({ type: 'Callout', label: /Stopped on step 2/ })?.text ?? '', /\/wt\/1 wasn't removed: Archive hook failed.*db still attached\./)
  assert.match(closeRow(view, 'release:back:/wt/1'), /^!.*db still attached/)
  assert.equal(view.find({ type: 'Checkbox', label: /Remove these workspaces/ })?.props.disabled, false, 'stopped: the choice is open again')
  await view.toggle({ type: 'Checkbox', label: /Remove these workspaces/ })
  await view.press({ type: 'Button', text: /^Check again and retry$/ })
  assert.deepEqual(hows, ['remove', 'detach'])
  assert.match(view.find({ type: 'Callout', label: /PROJ-1 closed out/ })?.text ?? '', /1 checkout moved off its branch/)
  await view.unmount()
})

test('mid-run, the row on its way spins on a muted ground; done rows show ✓, the rest wait, and the step counts', async () => {
  let release: (result: DeleteResult) => void = () => {}
  const held = new Promise<DeleteResult>((resolve) => (release = resolve))
  let deletes = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: twoWorkspaces, steps: [], cli: true }),
      'closeout.complete': () => ({ ok: true }),
      'closeout.release': () => ({ ok: true }),
      'closeout.delete': () => (deletes++ === 0 ? held : { ok: true, restore: null })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  const running = view.press({ type: 'Button', text: /^Close out$/ })
  await new Promise((resolve) => setTimeout(resolve, 50))
  const box = (key: string) => view.find({ testId: `row:${key}` })
  assert.equal(box('branch:back:PROJ-1_1')?.props.background, 'muted', 'the row on its way')
  assert.ok(view.findAll({ type: 'Spinner' }).some((sp) => sp.path.includes('.branch:back:PROJ-1_1/')), 'with a spinner for its ring')
  assert.equal(box('branch:back:PROJ-1_2')?.props.background, 'none')
  assert.match(closeRow(view, 'branch:back:PROJ-1_2'), /^PROJ-1_2/, 'still waiting: an empty ring')
  assert.match(closeRow(view, 'release:back:/wt/1'), /^✓/)
  assert.ok(view.find({ type: 'Text', text: '0 of 2 deleted' }))
  assert.ok(view.find({ type: 'Text', text: '· 2 done' }), 'step 1 already folded')
  release({ ok: true, restore: null })
  await running
  assert.match(closeRow(view, 'branch:back:PROJ-1_1'), /^✓/)
  assert.equal(box('branch:back:PROJ-1_1')?.props.background, 'none')
  await view.unmount()
})

/** A stack whose two branches are only local and merged: nothing checked out, nothing to keep. */
const cleanPlan = {
  kind: 'plan' as const,
  key: 'PROJ-1',
  workspaces: [],
  releases: [],
  branches: [1, 2].map((n) => ({
    repo: 'back',
    branch: `PROJ-1_${n}`,
    pr: { id: n, state: 'MERGED' as const, host: 'Bitbucket' as const },
    local: { action: 'delete' as const, tip: `t${n}` },
    origin: { action: 'gone' as const }
  }))
}

async function cleanPanel(check: () => CloseOutCheck = () => ({ view: cleanPlan, steps: [], cli: true })) {
  const listed: number[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': check,
      'closeout.delete': (input: DeleteCopy) => ({ ok: true, restore: `git branch ${input.branch} ${input.tip}` }),
      'stacks.list': () => (listed.push(1), { stacks: [], unmatched: [] })
    }
  })
  const view = await mount(panel, { host })
  return { view, listed }
}

test('steps with nothing to do start folded; a finished step folds; the toggle opens and folds it again', async () => {
  const { view } = await cleanPanel()
  await view.press({ type: 'Button', text: /^Close out stack/ })
  assert.equal(view.findAll({ type: 'Text', text: '· nothing to do' }).length, 2, 'steps 1 and 2')
  assert.match(view.find({ type: 'Card' })?.text ?? '', /Across 1 repo: 2 local branches to delete\./)
  await view.press({ type: 'IconButton', label: 'Show Mark workspaces Completed' })
  assert.ok(view.find({ type: 'Text', text: 'No workspaces on these branches.' }))
  await view.press({ type: 'IconButton', label: 'Fold Mark workspaces Completed' })
  assert.equal(view.find({ type: 'Text', text: 'No workspaces on these branches.' }), null)
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.ok(view.find({ type: 'Text', text: '· 2 deleted' }), 'step 3 finished: one line')
  assert.equal(closeRow(view, 'branch:back:PROJ-1_1'), '')
  await view.press({ type: 'IconButton', label: 'Show Clean up branches' })
  assert.match(closeRow(view, 'branch:back:PROJ-1_1'), /^✓/)
  await view.unmount()
})

test("once Close out leaves nothing of the stack, the top Back says All stacks and goes to the list; the bottom row and clock go", async () => {
  const { view, listed } = await cleanPanel()
  await view.press({ type: 'Button', text: /^Close out stack/ })
  assert.ok(view.find({ type: 'Button', text: '← Back to stack' }), 'before it runs, the stack is still there')
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.match(view.find({ type: 'Callout', label: /PROJ-1 closed out/ })?.text ?? '', /^PROJ-1 closed out 2 local branches deleted\.$/)
  assert.ok(view.find({ type: 'Button', text: '← All stacks' }))
  assert.equal(view.findAll({ type: 'Button' }).filter((b) => /All stacks|Back/.test(b.text)).length, 1, 'the top one is the only way out')
  assert.equal(view.find({ type: 'Text', text: /^Checked/ }), null, 'no clock ticking on a finished run')
  await view.press({ type: 'Button', text: '← All stacks' })
  assert.equal(listed.length, 1, 'the list is read')
  assert.match(view.summary().join('\n'), /No stacks/)
  await view.unmount()
})

test('the checklist spins each step a moment, even when the worker answers at once', async () => {
  const steps: CheckStep[] = [
    { id: 'repos', label: 'Find repos with PROJ-1', state: 'done' },
    { id: 'prs', label: 'Read PRs from Bitbucket', state: 'done' }
  ]
  // Each step spins 100 ms: sampled at 50 ms into the first, then at 150 ms into the second.
  Object.assign(panel.timing, { checkSpinMs: 100, checkHoldMs: 60 })
  try {
    const { view } = await cleanPanel(() => ({ view: cleanPlan, steps, cli: true }))
    const opening = view.press({ type: 'Button', text: /^Close out stack/ })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await view.settled()
    const marks = () => view.findAll({ type: 'Text' }).filter((t) => /Find repos|Read PRs/.test(t.text)).map((t) => t.props.muted)
    assert.ok(view.findAll({ type: 'Spinner' }).some((sp) => sp.path.includes('step:repos')), 'the first step spins')
    assert.deepEqual(marks(), [false, true], 'the second still waits')
    await new Promise((resolve) => setTimeout(resolve, 100))
    await view.settled()
    assert.ok(view.findAll({ type: 'Spinner' }).some((sp) => sp.path.includes('step:prs')), 'then the second')
    await opening
    await new Promise((resolve) => setTimeout(resolve, 200))
    await view.settled()
    assert.ok(view.find({ type: 'Card' }), 'the review comes after the list finished')
    await view.unmount()
  } finally {
    Object.assign(panel.timing, { checkSpinMs: 0, checkHoldMs: 0 })
  }
})

test("the checklist's pauses wait on the worker, whose timers aren't held back like the panel's", async () => {
  const waits: number[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: cleanPlan, steps: [{ id: 'repos', label: 'Find repos with PROJ-1', state: 'done' }], cli: true }),
      // Answers at once: a local timer would hold the review for the whole minute.
      'pace.wait': ({ ms }: { ms: number }) => (waits.push(ms), null)
    }
  })
  Object.assign(panel.timing, { checkSpinMs: 60_000, checkHoldMs: 60_000 })
  const view = await mount(panel, { host })
  try {
    await view.press({ type: 'Button', text: /^Close out stack/ })
    await view.settled()
    assert.ok(view.find({ type: 'Card' }), 'the review, once the worker answered each pause')
    assert.deepEqual(waits, [60_000, 60_000], 'the spin, then the hold')
  } finally {
    Object.assign(panel.timing, { checkSpinMs: 0, checkHoldMs: 0 })
    await view.unmount()
  }
})

test('a workspace that fails stops the run there; Retry carries on from it without redoing the rest', async () => {
  let failOnce = true
  const { view, completed } = await runPanel((path) => {
    if (path === '/wt/3' && failOnce) {
      failOnce = false
      return { ok: false, message: 'No worktree matches path:/wt/3' }
    }
    return { ok: true }
  })
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.match(view.find({ type: 'Callout', label: /Stopped on step 1/ })?.text ?? '', /PROJ-1_3 couldn't be marked Completed: No worktree matches path:\/wt\/3\. Everything before it is done/)
  assert.match(closeRow(view, 'ws:w3'), /^!.*No worktree matches/)
  assert.match(closeRow(view, 'ws:w1'), /^✓/)
  assert.ok(view.find({ type: 'Text', text: '1 of 2 done' }))
  assert.ok(view.find({ type: 'Text', text: 'No worktree matches path:/wt/3' }))
  await view.press({ type: 'Button', text: /^Check again and retry$/ })
  assert.deepEqual(completed, ['/wt/1', '/wt/3', '/wt/3'], '/wt/1 is not marked twice')
  assert.ok(view.find({ type: 'Callout', label: /PROJ-1 closed out/ }))
  await view.unmount()
})

test('step 2 deletes each copy in turn and lists how to restore it; a refused delete stops the run, and Retry checks again', async () => {
  let refuseOnce = true
  const { view, deleted } = await runPanel(
    () => ({ ok: true }),
    (input) => {
      if (input.side === 'origin' && refuseOnce) {
        refuseOnce = false
        return { ok: false, message: 'PR #7 still targets PROJ-1_2, so it was kept.' }
      }
      return { ok: true, restore: `git branch ${input.branch} ${input.tip}` }
    }
  )
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.match(view.find({ type: 'Callout', label: /Stopped on step 3/ })?.text ?? '', /PROJ-1_2 \(origin\) wasn't deleted: PR #7 still targets PROJ-1_2, so it was kept\. Everything before it is done/)
  assert.ok(view.find({ type: 'Text', text: 'local deleted · origin already closed' }))
  assert.match(closeRow(view, 'branch:back:PROJ-1_2'), /^!.*origin kept.*PR #7 still targets/)
  assert.match(view.find({ type: 'Collapsible', label: /Restore commands/ })?.text ?? '', /git branch PROJ-1_1 a/)
  await view.press({ type: 'Button', text: /^Check again and retry$/ })
  assert.deepEqual(deleted, ['PROJ-1_1:local', 'PROJ-1_2:origin', 'PROJ-1_2:origin'], 'the local copy is not deleted twice')
  assert.ok(view.find({ type: 'Callout', label: /PROJ-1 closed out/ }))
  await view.unmount()
})

test('a declined branch is kept unless ticked; ticking it counts it in and deletes it', async () => {
  const declined = {
    ...closeOutPlan,
    workspaces: [],
    branches: [
      {
        repo: 'back',
        branch: 'PROJ-1_5',
        pr: { id: 5, state: 'DECLINED' as const, host: 'Bitbucket' as const },
        local: { action: 'opt-in' as const, tip: 'd' },
        origin: { action: 'opt-in' as const, tip: 'e' }
      }
    ]
  }
  const deleted: DeleteCopy[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: declined, steps: [], cli: true }),
      'closeout.delete': (input: DeleteCopy) => (deleted.push(input), { ok: true, restore: 'r' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  assert.match(view.find({ type: 'Text', text: /PR #5 declined/ })?.text ?? '', /declined/)
  assert.ok(view.find({ type: 'Text', text: 'local kept · origin kept' }))
  assert.match(view.find({ type: 'Card' })?.text ?? '', /nothing to do\. 1 branch keeps a copy/)
  await view.toggle({ type: 'Checkbox', label: /Delete anyway/ })
  assert.ok(view.find({ type: 'Text', text: 'local to delete · origin to delete' }))
  assert.match(view.find({ type: 'Card' })?.text ?? '', /1 local and 1 origin/)
  await view.press({ type: 'Button', text: /^Close out$/ })
  assert.deepEqual(deleted.map((d) => [d.side, d.tip, d.optIn]), [['local', 'd', true], ['origin', 'e', true]])
  await view.press({ type: 'IconButton', label: 'Show Clean up branches' })
  assert.equal(view.find({ type: 'Checkbox', label: /Delete anyway/ })?.props.disabled, true, 'locked once it ran')
  await view.unmount()
})

test('while Close out checks, each step shows waiting, running, done, or failed with why', async () => {
  const steps: CheckStep[] = [
    { id: 'repos', label: 'Find repos with PROJ-1', state: 'done' },
    { id: 'fetch:back', label: 'Fetch back', state: 'running' },
    { id: 'fetch:front', label: 'Fetch front', state: 'failed', message: 'no network.' },
    { id: 'cli', label: 'Check the orca CLI', state: 'waiting' }
  ]
  const view = await mount(() => (
    <panel.PanelView {...viewProps} current={stack([entry(1)])} closeOut={{ phase: 'checking', steps }} />
  ))
  assert.match(
    view.find({ type: 'Callout', label: /Checking before anything changes/ })?.text ?? '',
    /Find repos with PROJ-1.*Fetch back.*Fetch front.*no network\..*Check the orca CLI/
  )
  const ring = (tone: string) => view.findAll({ type: 'Box' }).filter((b) => b.props.border === tone && b.props.radius === 'full')
  assert.equal(ring('success').length, 1, 'a green ring')
  assert.equal(view.find({ type: 'Text', text: '✓' })?.props.tone, 'success', 'with a check in it')
  assert.ok(view.find({ type: 'Spinner', label: 'Running' }), 'running')
  assert.equal(ring('danger').length, 1, 'a red ring')
  assert.equal(view.find({ type: 'Text', text: '!' })?.props.tone, 'danger')
  assert.equal(view.findAll({ type: 'Badge' }).length, 0, 'no badges with dots')
  assert.equal(view.find({ type: 'Text', text: 'Check the orca CLI' })?.props.muted, true, 'waiting')
  await view.unmount()
})

test('a check step posted after the check answered leaves the review up', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({ view: closeOutPlan, steps: [], cli: true })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: /^Close out stack/ })
  await view.post('closeout.progress', { id: 'repos', label: 'Find repos with PROJ-1', state: 'done' })
  assert.equal(view.find({ type: 'Callout', label: /Checking/ }), null)
  assert.ok(view.find({ type: 'Card' }))
  await view.unmount()
})

test('when the check answers, every step shows as it ended and holds a moment before the review', async () => {
  panel.timing.checkHoldMs = 60
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': () => allMerged,
      'closeout.check': () => ({
        view: closeOutPlan,
        steps: [
          { id: 'repos', label: 'Find repos with PROJ-1', state: 'done' },
          { id: 'cli', label: 'Check the orca CLI', state: 'done' }
        ],
        cli: true
      })
    }
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ type: 'Button', text: /^Close out stack/ })
    const checking = view.find({ type: 'Callout', label: /Checking before anything changes/ })
    assert.match(checking?.text ?? '', /Find repos with PROJ-1.*Check the orca CLI/, 'held on the finished checklist')
    assert.equal(view.findAll({ type: 'Text', text: '✓' }).length, 2, 'every step finished, even ones whose post came late')
    assert.equal(view.find({ type: 'Card' }), null)
    await new Promise((resolve) => setTimeout(resolve, 120))
    await view.settled()
    assert.ok(view.find({ type: 'Card' }), 'then the review')
  } finally {
    panel.timing.checkHoldMs = 0
    await view.unmount()
  }
})

test("while the PRs load, the toolbar holds Restack and Push's slot with a placeholder, so Close out doesn't flash in late", async () => {
  const loading = await mount(() => <panel.PanelView {...viewProps} current={stack([entry(1), entry(2)])} prs={null} onCloseOut={() => {}} />)
  assert.equal(button(loading, /^Restack/), null)
  assert.equal(button(loading, /^Push/), null)
  assert.equal(button(loading, /^Close out/), null)
  assert.equal(button(loading, /^Loading PRs/)?.disabled, true, "a disabled button, so the slot is a button's height and nothing shifts")
  assert.ok(button(loading, /^Update/), 'Update needs no PRs')
  await loading.unmount()
})

test("a failed stack read shows the error alone, with no spinner left running", async () => {
  const view = await mount(() => <panel.PanelView {...viewProps} current={null} readError="ENOENT: no such file or directory" />)
  assert.ok(view.find({ type: 'Callout', label: /Couldn't read the stack/ }))
  assert.equal(view.find({ type: 'Spinner' }), null)
  await view.unmount()
})

/** The stack's PRs with _2's CI as each `prs.get` finds it, in turn; the last one repeats. */
function ciPanel(rollups: Array<NonNullable<PrInfo['ci']>['rollup']>) {
  let reads = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own'],
    requests: {
      'stack.get': () => stack([entry(1), entry(2)]),
      'prs.get': (): PrsView => {
        const rollup = rollups[Math.min(reads++, rollups.length - 1)]
        return { kind: 'ok', byBranch: { 'PROJ-1_2': prInfo(12, 'PROJ-1_1', { ci: { rollup, url: 'https://ci/build' } }) } }
      }
    }
  })
  return { host, reads: () => reads }
}

test('while CI runs, the PRs are read again until it finishes, then the polling stops', async () => {
  panel.timing.ciPollMs = 10
  const { host, reads } = ciPanel(['INPROGRESS', 'INPROGRESS', 'SUCCESSFUL'])
  const view = await mount(panel, { host })
  try {
    const pill = view.find({ type: 'Button', text: 'CI running' })
    assert.equal(pill?.props.tone, 'accent')
    assert.equal(pill?.props.tooltip, 'Open the CI build')
    assert.equal(pill?.props.icon, 'refresh', 'its icon says the state')
    const column = (path = '') => path.replace(/\/(pr|ci):.*$/, '')
    const prPill = view.find({ type: 'Button', text: /^PR #/ })
    assert.ok(pill?.path.includes('ci:') && column(pill.path) === column(prPill?.path), "in the PR's column, under its pill")
    assert.equal(view.find({ type: 'Button', text: /^PR #/ })?.props.icon, 'open-external', "the PR's says it opens")
    await view.press(pill!)
    assert.deepEqual(view.host.callsOf('shell.openExternal'), [{ url: 'https://ci/build' }], 'pressing it opens the build')
    await ticks(view)
    await ticks(view)
    assert.equal(view.find({ type: 'Button', text: 'CI passed' })?.props.tone, 'success')
    const done = reads()
    await ticks(view)
    assert.equal(reads(), done, 'nothing running: no more reads')
  } finally {
    panel.timing.ciPollMs = 30_000
    await view.unmount()
  }
})

test("a hidden panel doesn't poll CI", async () => {
  panel.timing.ciPollMs = 10
  const { host, reads } = ciPanel(['INPROGRESS'])
  const view = await mount(panel, { host, visible: false })
  try {
    const before = reads()
    await ticks(view)
    assert.equal(reads(), before)
  } finally {
    panel.timing.ciPollMs = 30_000
    await view.unmount()
  }
})
