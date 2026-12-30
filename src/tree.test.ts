// The stack as indented rows: nesting, colored badges, detail text, border tone and live progress.
import { assert, test } from 'orca/testing'
import type { PrInfo } from './pr-host'
import type { StackEntry, StackResult } from './stack'
import { buildRows, parentLost, repoTab, type Progress, type StackRowView } from './tree'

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
const stack = (entries: StackEntry[]): Extract<StackResult, { kind: 'stack' }> => ({
  kind: 'stack',
  key: 'PROJ-1',
  current: 'PROJ-1_2',
  defaultBranch: 'develop',
  fetchedAt: null,
  entries
})
const pr = (id: number, destination: string, overrides: Partial<PrInfo> = {}): PrInfo => ({
  id,
  url: `https://bb/pr/${id}`,
  title: `PR ${id}`,
  state: 'OPEN',
  draft: true,
  destination,
  sourceCommit: null,
  host: 'Bitbucket',
  ...overrides
})
const row = (rows: StackRowView[], label: string) => rows.find((r) => r.label === label)!
const badges = (r: StackRowView) => r.badges.map((b) => `${b.tone}:${b.text}`)
/** A card as drawn: its badges on the left, then its right column (→): the PR's pill, CI's under it. */
const pills = (r: StackRowView) => [...badges(r), ...[r.pr, r.ci].flatMap((b) => (b ? [`→ ${b.tone}:${b.text}`] : []))]

test('lists the top of the stack first, down to the default branch, and marks the checked-out one', () => {
  const rows = buildRows(stack([entry(1), entry(2), entry(3)]), null, {})
  assert.deepEqual(
    rows.map((r) => [r.label, r.current]),
    [
      ['PROJ-1_3', false],
      ['PROJ-1_2', true],
      ['PROJ-1_1', false],
      ['develop', false]
    ]
  )
})

test('a branch whose parent merged sits on the default branch; a stack above a missing parent is listed above it, in danger', () => {
  const rows = buildRows(
    stack([
      entry(2, { parent: 'develop', parentReason: 'merged-previous' }),
      entry(3),
      entry(5, { parent: null, parentReason: 'missing', ahead: null, behind: null })
    ]),
    null,
    {}
  )
  assert.deepEqual(
    rows.map((r) => r.label),
    ['PROJ-1_5', 'PROJ-1_3', 'PROJ-1_2', 'develop']
  )
  assert.deepEqual(badges(row(rows, 'PROJ-1_5')), ['danger:parent missing'])
  assert.equal(row(rows, 'PROJ-1_5').tone, 'danger')
  assert.match(row(rows, 'PROJ-1_2').detail, /PROJ-1_1 merged into develop/)
})

test('a clean branch is green and in sync; problems are amber and set the border', () => {
  const rows = buildRows(
    stack([
      entry(1),
      entry(2, { behind: 2, needsPush: true }),
      entry(3, { onOrigin: false, needsPush: true }),
      entry(4, { worktree: '/code/wt' })
    ]),
    { kind: 'ok', byBranch: {} },
    {}
  )
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), ['success:in sync'])
  assert.equal(row(rows, 'PROJ-1_1').tone, 'success')
  assert.deepEqual(badges(row(rows, 'PROJ-1_2')), ['warning:2 behind', 'warning:needs push'])
  assert.equal(row(rows, 'PROJ-1_2').tone, 'warning')
  assert.deepEqual(badges(row(rows, 'PROJ-1_3')), ['warning:not pushed'])
  assert.deepEqual(badges(row(rows, 'PROJ-1_4')), ['warning:other worktree'])
  assert.equal(row(rows, 'develop').tone, null)
  assert.deepEqual(badges(row(rows, 'develop')), ['neutral:base'], 'marked by its role, not a status color')
})

test('the PR is a badge colored by its state; a wrong target is amber; no PR goes in the detail', () => {
  const rows = buildRows(
    stack([entry(1), entry(2), entry(3), entry(4)]),
    {
      kind: 'ok',
      byBranch: {
        'PROJ-1_1': pr(11, 'develop', { state: 'MERGED', draft: false }),
        'PROJ-1_2': pr(12, 'PROJ-1_1'),
        'PROJ-1_3': pr(13, 'develop')
      }
    },
    {}
  )
  assert.deepEqual(pills(row(rows, 'PROJ-1_1')), ['success:in sync', '→ success:PR #11 merged'])
  assert.deepEqual(pills(row(rows, 'PROJ-1_2')), ['success:in sync', '→ neutral:PR #12 draft'])
  assert.equal(row(rows, 'PROJ-1_2').pr?.href, 'https://bb/pr/12', 'the PR pill links to the PR')
  assert.equal(row(rows, 'PROJ-1_2').badges[0].href, undefined)
  assert.deepEqual(pills(row(rows, 'PROJ-1_3')), ['warning:wrong target', '→ neutral:PR #13 draft'])
  assert.match(row(rows, 'PROJ-1_3').detail, /PR targets develop, should be PROJ-1_2/)
  assert.match(row(rows, 'PROJ-1_4').detail, /no PR/)
})

test('live progress leads: blue while working, green when done, red when it fails', () => {
  const progress: Record<string, Progress> = {
    'PROJ-1_1': { branch: 'PROJ-1_1', phase: 'pushed', from: 'aaaaaaa', to: 'bbbbbbb' },
    'PROJ-1_2': { branch: 'PROJ-1_2', phase: 'pushing', from: 'ccccccc', to: 'ddddddd' },
    'PROJ-1_3': { branch: 'PROJ-1_3', phase: 'failed', message: 'stale info' },
    'PROJ-1_4': { branch: 'PROJ-1_4', phase: 'rebased', from: 'eeeeeee', to: 'fffffff' },
    'PROJ-1_5': { branch: 'PROJ-1_5', phase: 'rebasing' }
  }
  const rows = buildRows(stack([1, 2, 3, 4, 5].map((n) => entry(n))), null, progress)
  assert.equal(badges(row(rows, 'PROJ-1_1'))[0], 'success:pushed')
  assert.match(row(rows, 'PROJ-1_1').detail, /^origin aaaaaaa → bbbbbbb/)
  assert.equal(badges(row(rows, 'PROJ-1_2'))[0], 'accent:pushing…')
  assert.equal(row(rows, 'PROJ-1_2').tone, 'accent')
  assert.equal(badges(row(rows, 'PROJ-1_3'))[0], 'danger:failed')
  assert.match(row(rows, 'PROJ-1_3').detail, /^stale info/)
  assert.equal(row(rows, 'PROJ-1_3').tone, 'danger')
  assert.equal(badges(row(rows, 'PROJ-1_4'))[0], 'success:rebased')
  assert.match(row(rows, 'PROJ-1_4').detail, /^eeeeeee → fffffff/)
  assert.equal(badges(row(rows, 'PROJ-1_5'))[0], 'accent:rebasing…')
  // While working, "in sync" is not claimed.
  assert.ok(!badges(row(rows, 'PROJ-1_2')).includes('success:in sync'))
})

test('a stack with no default branch has no root row', () => {
  const rows = buildRows({ ...stack([entry(1, { parent: null, parentReason: 'missing' })]), defaultBranch: null }, null, {})
  assert.deepEqual(rows.map((r) => r.label), ['PROJ-1_1'])
})

test('a live step replaces the state it is resolving: no "needs push" while pushing, no "behind" while rebasing', () => {
  const rows = buildRows(
    stack([entry(1, { needsPush: true }), entry(2, { behind: 1, needsPush: true }), entry(3, { onOrigin: false, needsPush: true })]),
    null,
    {
      'PROJ-1_1': { branch: 'PROJ-1_1', phase: 'pushed', from: 'a', to: 'b' },
      'PROJ-1_2': { branch: 'PROJ-1_2', phase: 'rebasing' },
      'PROJ-1_3': { branch: 'PROJ-1_3', phase: 'pushing', to: 'c' }
    }
  )
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), ['success:pushed'])
  assert.equal(row(rows, 'PROJ-1_1').tone, 'success')
  assert.deepEqual(badges(row(rows, 'PROJ-1_2')), ['accent:rebasing…', 'warning:needs push'])
  assert.deepEqual(badges(row(rows, 'PROJ-1_3')), ['accent:pushing…'])
})

test("while the PRs load, a clean branch claims nothing: a PR can still find it off target or merged", () => {
  const rows = buildRows(stack([entry(1), entry(2, { behind: 1 })]), null, {})
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), [], 'no "in sync" yet')
  assert.equal(row(rows, 'PROJ-1_1').tone, 'neutral', 'and no green border')
  assert.deepEqual(badges(row(rows, 'PROJ-1_2')), ['warning:1 behind'], "git's problems show at once: PRs only add to them")
})

test('with the PRs unavailable, "in sync" is what git says', () => {
  const rows = buildRows(stack([entry(1)]), { kind: 'unavailable', reason: 'no-host' }, {})
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), ['success:in sync'])
})

test("a PR's pill uses its host's word for a PR closed unmerged, and opens it in that host", () => {
  const pill = (host: PrInfo['host']) =>
    row(buildRows(stack([entry(1)]), { kind: 'ok', byBranch: { 'PROJ-1_1': pr(11, 'develop', { state: 'DECLINED', host }) } }, {}), 'PROJ-1_1').pr
  assert.deepEqual([pill('Bitbucket')?.text, pill('Bitbucket')?.tooltip], ['PR #11 declined', 'Open in Bitbucket'])
  assert.deepEqual([pill('GitHub')?.text, pill('GitHub')?.tooltip], ['PR #11 closed', 'Open in GitHub'])
})

test('a branch already in develop is green "in develop" instead of "in sync"', () => {
  const rows = buildRows(stack([entry(1, { inDefault: true, ahead: 0 }), entry(2)]), null, {})
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), ['success:in develop'])
})

test("a merged branch's badge names the repo's own default branch", () => {
  const onMain = { ...stack([entry(1, { parent: 'main', inDefault: true, ahead: 0 }), entry(2)]), defaultBranch: 'main' }
  assert.deepEqual(badges(row(buildRows(onMain, null, {}), 'PROJ-1_1')), ['success:in main'])
})

test('a merged branch deleted from origin is just "in develop", not "not pushed"', () => {
  const rows = buildRows(stack([entry(1, { inDefault: true, ahead: 0, onOrigin: false, needsPush: true }), entry(2)]), null, {})
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), ['success:in develop'])
  assert.equal(row(rows, 'PROJ-1_1').tone, 'success')
})

test('a merged branch is green even when develop has moved past it', () => {
  const rows = buildRows(stack([entry(1, { inDefault: true, ahead: 0, behind: 1 }), entry(2)]), null, {})
  assert.deepEqual(badges(row(rows, 'PROJ-1_1')), ['success:in develop'])
  assert.equal(row(rows, 'PROJ-1_1').tone, 'success')
})

test('a branch whose parent merged says which branch merged, and into what', () => {
  const rows = buildRows(stack([entry(2, { parent: 'develop', parentReason: 'merged-previous' })]), null, {})
  assert.match(row(rows, 'PROJ-1_2').detail, /PROJ-1_1 merged into develop/)
  assert.ok(!/below merged/.test(row(rows, 'PROJ-1_2').detail))
})

test('a branch already in develop has no parent to lose', () => {
  const orphan = { parent: null, parentReason: 'missing' as const, ahead: null, behind: null }
  assert.equal(parentLost(entry(3, orphan)), true)
  assert.equal(parentLost(entry(3, { ...orphan, inDefault: true, merged: true })), false)
})

test('a merged branch is faded: only a green "merged" badge, gray border, nothing else', () => {
  const rows = buildRows(
    stack([entry(1, { inDefault: true, merged: true, ahead: 0, behind: 2, onOrigin: false }), entry(2)]),
    { kind: 'ok', byBranch: { 'PROJ-1_1': pr(11, 'develop', { state: 'MERGED', draft: false }) } },
    {}
  )
  const first = row(rows, 'PROJ-1_1')
  assert.deepEqual(badges(first), ['success:merged'])
  assert.equal(first.faded, true)
  assert.equal(first.tone, null)
  assert.match(first.detail, /PR #11/)
  assert.equal(row(rows, 'PROJ-1_2').faded, false)
})

test('an empty branch already contained in develop is not faded', () => {
  const rows = buildRows(stack([entry(1, { inDefault: true, merged: false, ahead: 0 })]), null, {})
  assert.equal(row(rows, 'PROJ-1_1').faded, false)
})

test('a branch Claude Code is resolving is blue and says so', () => {
  const rows = buildRows(stack([entry(1), entry(2, { behind: 1 })]), null, {
    'PROJ-1_2': { branch: 'PROJ-1_2', phase: 'resolving' }
  })
  assert.deepEqual(badges(row(rows, 'PROJ-1_2'))[0], 'accent:Claude Code resolving…')
  assert.equal(row(rows, 'PROJ-1_2').tone, 'accent')
  assert.equal(row(rows, 'PROJ-1_2').resolving, true)
  assert.equal(row(rows, 'PROJ-1_1').resolving, false)
})


test('across a gap with the branch below merged: on develop, Retarget off the merged branch, lost if its PR targets the gap', () => {
  const merged = entry(1, { inDefault: true, merged: true, onOrigin: false })
  const above = entry(3, { parent: 'develop', parentReason: 'merged-previous', skipped: ['PROJ-1_2'] })
  const rows = (destination: string) =>
    buildRows(stack([merged, above]), { kind: 'ok', byBranch: { 'PROJ-1_3': pr(13, destination) } }, {})

  const onDevelop = rows('develop')
  assert.deepEqual(pills(row(onDevelop, 'PROJ-1_3')), ['success:in sync', '→ neutral:PR #13 draft'])
  assert.match(row(onDevelop, 'PROJ-1_3').detail, /PROJ-1_1 merged into develop/)

  const onMerged = rows('PROJ-1_1')
  assert.equal(row(onMerged, 'PROJ-1_3').retargetTo, 'develop')
  assert.ok(!badges(row(onMerged, 'PROJ-1_3')).includes('danger:parent missing'))

  const onGap = rows('PROJ-1_2')
  assert.equal(badges(row(onGap, 'PROJ-1_3'))[0], 'danger:parent missing')
  assert.match(row(onGap, 'PROJ-1_3').detail, /PR targets PROJ-1_2, which is gone/)
})

test('a branch that skips a gap says so quietly; its PR targeting the gap makes it a missing parent', () => {
  const skipping = entry(3, { parent: 'PROJ-1_1', parentReason: 'skipped', skipped: ['PROJ-1_2'] })
  const onParent = buildRows(stack([entry(1), skipping]), { kind: 'ok', byBranch: { 'PROJ-1_3': pr(13, 'PROJ-1_1') } }, {})
  assert.deepEqual(pills(row(onParent, 'PROJ-1_3')), ['success:in sync', '→ neutral:PR #13 draft'])
  assert.match(row(onParent, 'PROJ-1_3').detail, /skips PROJ-1_2 \(no branch here\)/)
  assert.equal(row(onParent, 'PROJ-1_3').retargetTo, null)
  assert.deepEqual(onParent.map((r) => r.label), ['PROJ-1_3', 'PROJ-1_1', 'develop'], 'listed on its parent')

  const onGap = buildRows(stack([entry(1), skipping]), { kind: 'ok', byBranch: { 'PROJ-1_3': pr(13, 'PROJ-1_2') } }, {})
  assert.equal(badges(row(onGap, 'PROJ-1_3'))[0], 'danger:parent missing')
  assert.equal(row(onGap, 'PROJ-1_3').retargetTo, null, "no Retarget: the PR's own target is gone")
  assert.match(row(onGap, 'PROJ-1_3').detail, /PR targets PROJ-1_2, which is gone/)
})

test("a branch merged into its parent says so instead of 'not pushed'; the parent shows what only origin has; no Retarget onto it", () => {
  // APP-33: _2's PR merged into _1 and Bitbucket deleted _2; _3's PR was moved onto _1.
  const rows = buildRows(
    stack([
      entry(1, { needsPush: true, originOnly: ['b1b6285 PROJ-1-2'] }),
      entry(2, { onOrigin: false, needsPush: true, mergedInto: 'PROJ-1_1' }),
      entry(3)
    ]),
    {
      kind: 'ok',
      byBranch: {
        'PROJ-1_1': pr(11, 'develop'),
        'PROJ-1_2': pr(12, 'PROJ-1_1', { state: 'MERGED' }),
        'PROJ-1_3': pr(13, 'PROJ-1_1')
      }
    },
    {}
  )
  assert.deepEqual(pills(row(rows, 'PROJ-1_2')), ['warning:merged into PROJ-1_1', '→ success:PR #12 merged'])
  assert.equal(row(rows, 'PROJ-1_2').faded, false, 'not done: it needs a decision')
  assert.deepEqual(pills(row(rows, 'PROJ-1_1')), ['warning:1 only on origin', '→ neutral:PR #11 draft'])
  assert.match(row(rows, 'PROJ-1_1').detail, /origin has b1b6285 PROJ-1-2/)
  assert.ok(!badges(row(rows, 'PROJ-1_3')).includes('warning:wrong target'), 'its parent is about to change')
  assert.equal(row(rows, 'PROJ-1_3').retargetTo, null)
})

test("a PR merged into its parent that the parent lost is flagged; the branch above isn't sent to Retarget onto it", () => {
  // APP-33 after Push overwrote the merge: _2 is back on origin, its PR still merged into _1.
  const rows = buildRows(
    stack([entry(1), entry(2), entry(3)]),
    {
      kind: 'ok',
      byBranch: {
        'PROJ-1_2': pr(12, 'PROJ-1_1', { state: 'MERGED' }),
        'PROJ-1_3': pr(13, 'PROJ-1_1')
      }
    },
    {}
  )
  assert.deepEqual(pills(row(rows, 'PROJ-1_2')), ['warning:PR merged, not in PROJ-1_1', '→ success:PR #12 merged'])
  assert.equal(row(rows, 'PROJ-1_3').retargetTo, null)
  assert.ok(!badges(row(rows, 'PROJ-1_3')).includes('warning:wrong target'))
})

test("an open PR's CI sits under its PR's pill, on the card's right: red when it failed (and so the border), blue while running, green when passed", () => {
  const ci = (rollup: NonNullable<PrInfo['ci']>['rollup'], url: string | null = `https://ci/${rollup}`) => ({ ci: { rollup, url } })
  const rows = buildRows(
    stack([entry(1), entry(2), entry(3), entry(4), entry(5), entry(6)]),
    {
      kind: 'ok',
      byBranch: {
        'PROJ-1_1': pr(11, 'develop', ci('FAILED')),
        'PROJ-1_2': pr(12, 'PROJ-1_1', ci('INPROGRESS')),
        'PROJ-1_3': pr(13, 'PROJ-1_2', ci('SUCCESSFUL')),
        'PROJ-1_4': pr(14, 'PROJ-1_3', ci('UNKNOWN', null)),
        'PROJ-1_5': pr(15, 'PROJ-1_4', ci('NONE', null)),
        'PROJ-1_6': pr(16, 'PROJ-1_5')
      }
    },
    {}
  )
  assert.deepEqual(pills(row(rows, 'PROJ-1_1')), ['success:in sync', '→ neutral:PR #11 draft', '→ danger:CI failed'])
  assert.equal(row(rows, 'PROJ-1_1').ci?.href, 'https://ci/FAILED', 'the CI pill opens the check')
  assert.equal(row(rows, 'PROJ-1_1').ci?.tooltip, 'Open the CI build')
  assert.equal(row(rows, 'PROJ-1_1').tone, 'danger')
  assert.deepEqual(pills(row(rows, 'PROJ-1_2')), ['success:in sync', '→ neutral:PR #12 draft', '→ accent:CI running'])
  assert.deepEqual(pills(row(rows, 'PROJ-1_3')), ['success:in sync', '→ neutral:PR #13 draft', '→ success:CI passed'])
  assert.deepEqual(pills(row(rows, 'PROJ-1_4')), ['success:in sync', '→ neutral:PR #14 draft', '→ neutral:CI unknown'])
  assert.equal(row(rows, 'PROJ-1_4').ci?.href, undefined)
  assert.deepEqual(pills(row(rows, 'PROJ-1_5')), ['success:in sync', '→ neutral:PR #15 draft'], 'no checks: no CI badge')
  assert.deepEqual(pills(row(rows, 'PROJ-1_6')), ['success:in sync', '→ neutral:PR #16 draft'])
  // Its icon says the state, since an outline button doesn't show its tone; the PR's keeps ↗.
  assert.deepEqual(
    ['PROJ-1_1', 'PROJ-1_2', 'PROJ-1_3', 'PROJ-1_4'].map((b) => row(rows, b).ci?.icon),
    ['error', 'refresh', 'check', 'info']
  )
  assert.equal(row(rows, 'PROJ-1_1').pr?.icon, undefined)
})

test('a repo tab names the branch numbers it holds, and says when a branch is behind or waits to be pushed', () => {
  assert.deepEqual(repoTab([entry(1)]), { range: '_1', attention: false })
  assert.deepEqual(repoTab([entry(2), entry(3), entry(5)]), { range: '_2–_5', attention: false })
  assert.equal(repoTab([entry(1), entry(2, { behind: 1 })]).attention, true)
  assert.equal(repoTab([entry(1, { onOrigin: false })]).attention, true)
  assert.equal(repoTab([entry(1, { needsPush: true })]).attention, true)
  assert.equal(repoTab([entry(1, { behind: 3, onOrigin: false, inDefault: true })]).attention, false, 'a merged branch is done')
})
