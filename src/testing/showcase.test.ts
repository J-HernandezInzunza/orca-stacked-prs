// The showcase the listing images are drawn from: every read of it has to tell the same story, so one
// image can't contradict another.
import { assert, test } from 'orca/testing'
import type { PrCounts, PrsView, StackStatus, StackSummary, StackView } from '../protocol'
import { showcase } from './showcase'

type Reads = {
  list: () => { stacks: StackSummary[]; unmatched: string[] }
  stack: (input: { key?: string; repo?: string }) => StackView
  prs: (input: { key: string; repo?: string }) => PrsView
  status: (input: { key: string }) => StackStatus
}

function reads(focus: string | null, bitbucket = true): Reads {
  const requests = showcase(focus, { bitbucket }).requests as Record<string, (input?: unknown) => unknown>
  return {
    list: () => requests['stacks.list']() as ReturnType<Reads['list']>,
    stack: (input) => requests['stack.get'](input) as StackView,
    prs: (input) => requests['prs.get'](input) as PrsView,
    status: (input) => requests['stacks.status'](input) as StackStatus
  }
}

const counts = (status: PrCounts | { kind: 'unavailable' }) =>
  status.kind === 'ok' ? { open: status.open, merged: status.merged, declined: status.declined, none: status.none } : 'unavailable'

for (const bitbucket of [true, false])
test(`each listed stack's branches, repos and PR counts are what its own pages read (Bitbucket ${bitbucket ? 'connected' : 'not yet'})`, () => {
  const world = reads(null, bitbucket)
  const { stacks } = world.list()
  assert.ok(stacks.length >= 5, 'enough stacks to fill the list')
  for (const summary of stacks) {
    const status = world.status({ key: summary.key })
    const branches: string[] = []
    const totals = { open: 0, merged: 0, declined: 0, none: 0 }
    summary.repos.forEach((repo, i) => {
      const view = world.stack({ key: summary.key, repo })
      assert.equal(view.kind, 'stack', `${summary.key} in ${repo}`)
      if (view.kind !== 'stack') return
      assert.equal(view.repo, repo)
      assert.deepEqual(view.repos, summary.repos)
      assert.equal(summary.perRepo[i].branches, view.entries.length, `${summary.key} ${repo}: branch count`)
      branches.push(...view.entries.map((e) => e.branch))

      const prs = world.prs({ key: summary.key, repo })
      const listed = status.repos.find((r) => r.repo === repo)
      assert.ok(listed, `${summary.key}: status for ${repo}`)
      if (prs.kind !== 'ok') {
        assert.equal(listed!.kind, 'unavailable', `${summary.key} ${repo}: unread PRs read as unread in the list`)
        return
      }
      const byState = { open: 0, merged: 0, declined: 0, none: 0 }
      for (const entry of view.entries) {
        const pr = prs.byBranch[entry.branch]
        if (!pr) byState.none++
        else if (pr.state === 'OPEN') byState.open++
        else if (pr.state === 'MERGED') byState.merged++
        else byState.declined++
      }
      assert.deepEqual(counts(listed!), byState, `${summary.key} ${repo}: the list's pills`)
      for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += byState[k]
    })
    assert.deepEqual([...branches].sort(), [...summary.branches].sort(), `${summary.key}: branches`)
    if (status.repos.every((r) => r.kind === 'ok')) assert.deepEqual(counts(status), totals, `${summary.key}: totals`)
  }
})

test('the focus picks the stack a workspace is on, and the list marks only that one', () => {
  for (const focus of ['APP-51', 'APP-42', 'APP-57']) {
    const world = reads(focus)
    const view = world.stack({})
    assert.equal(view.kind === 'stack' && view.key, focus)
    assert.deepEqual(
      world.list().stacks.filter((s) => s.focused).map((s) => s.key),
      [focus]
    )
  }
  const home = reads(null)
  assert.equal(home.stack({}).kind, 'standalone', 'no focus: on develop, so the panel opens on the list')
  assert.deepEqual(home.list().stacks.filter((s) => s.focused), [])
})

test("a stack page without a repo opens on the focused workspace's repo, and its PRs come from that repo's host", () => {
  const world = reads('APP-42')
  const view = world.stack({ key: 'APP-42' })
  assert.equal(view.kind === 'stack' && view.repo, 'dashboard')
  assert.equal(world.prs({ key: 'APP-57' }).kind, 'ok', 'APP-57 is on Bitbucket, connected')
  assert.equal(reads('APP-57', false).prs({ key: 'APP-57' }).kind, 'unavailable', 'and before connecting, not read')
})

test("the connected machine has nothing to fix: every stack's PRs read, so the main images show no alert", () => {
  const world = reads(null)
  for (const summary of world.list().stacks) assert.equal(world.status({ key: summary.key }).kind, 'ok', summary.key)
})

test("the Atlassian page's images agree with the machine: its Bitbucket state is the moment's, and the Jira team is set", () => {
  for (const bitbucket of [true, false]) {
    const scenario = showcase(null, { bitbucket, atlassian: true })
    assert.deepEqual(scenario.persisted, { plugin: { atlassianOpen: true } })
    assert.equal(scenario.storage?.jiraTeam, 'acme')
    const status = (scenario.requests as Record<string, unknown>)['bitbucket.status'] as { state: string }
    assert.equal(status.state, bitbucket ? 'connected' : 'signed-out')
  }
  assert.equal(showcase(null).persisted, undefined, 'other images open on the stacks')
})

test("Claude Code's moments: resolving APP-51_3's conflict, then done with it on its parent and waiting for a push", () => {
  for (const claude of ['working', 'finished'] as const) {
    const scenario = showcase('APP-51', { claude })
    const record = (scenario.storage?.agents as Record<string, { state: string; branches: string[] }> | undefined)?.['ws-1']
    assert.equal(record?.state, claude, 'the panel restores Claude Code from storage')
    assert.deepEqual(record?.branches, ['APP-51_3'], 'the branch whose restack conflicted')
    assert.deepEqual(
      scenario.events?.map((e) => e.event),
      ['workspace.changed'],
      'focused on the workspace that started it'
    )
    const requests = scenario.requests as Record<string, (input?: unknown) => unknown>
    const view = requests['stack.get']({}) as Extract<StackView, { kind: 'stack' }>
    const top = view.entries.find((e) => e.branch === 'APP-51_3')!
    if (claude === 'working') assert.equal(top.behind, 1, 'still behind while it works')
    else assert.deepEqual([top.behind, top.needsPush], [0, true], 'on its parent, not pushed: Claude Code never pushes')
    const answer = requests['agent.alive'] as unknown
    const alive = (typeof answer === 'function' ? answer() : answer) as { alive: boolean; state: string }
    assert.equal(alive.state, claude === 'working' ? 'working' : 'done')
  }
  assert.equal(showcase('APP-51').storage?.agents, undefined, 'no Claude Code in the other images')
})
