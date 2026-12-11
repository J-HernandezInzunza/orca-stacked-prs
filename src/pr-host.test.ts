// The host-neutral PR rules: which of a key's PRs stands for each branch.
import { assert, test } from 'orca/testing'
import { byBranch, readStackPrs, type HostPr, type PrHost } from './pr-host'

const pr = (id: number, source: string, state: HostPr['state'] = 'OPEN'): HostPr => ({
  id,
  url: `https://host/pr/${id}`,
  title: `PR ${id}`,
  state,
  draft: false,
  destination: 'develop',
  sourceCommit: null,
  host: 'Bitbucket',
  ci: null,
  source
})

test('an open PR wins over a newer merged or declined one', () => {
  const prs = byBranch('PROJ-1', [pr(22, 'PROJ-1_1', 'MERGED'), pr(21, 'PROJ-1_1', 'DECLINED'), pr(20, 'PROJ-1_1', 'OPEN')])
  assert.equal(prs['PROJ-1_1']?.id, 20)
})

test('with none open, the first listed (newest) wins, and merged beats a newer declined', () => {
  assert.equal(byBranch('PROJ-1', [pr(12, 'PROJ-1_1', 'MERGED'), pr(11, 'PROJ-1_1', 'MERGED')])['PROJ-1_1']?.id, 12)
  assert.equal(byBranch('PROJ-1', [pr(12, 'PROJ-1_1', 'DECLINED'), pr(11, 'PROJ-1_1', 'MERGED')])['PROJ-1_1']?.id, 11)
})

test("only the key's own <key>_<n> branches count, and the source isn't kept", () => {
  const prs = byBranch('PROJ-1', [pr(1, 'PROJ-1_1'), pr(2, 'XPROJ-1_1'), pr(3, 'PROJ-1_1_old'), pr(4, 'PROJ-1_x_2'), pr(5, 'PROJ-12_1')])
  assert.deepEqual(Object.keys(prs), ['PROJ-1_1'])
  assert.equal('source' in (prs['PROJ-1_1'] ?? {}), false)
})

/** A host whose list answers with `listed`. */
const listing = (listed: Awaited<ReturnType<PrHost['list']>>): PrHost => ({
  name: 'Bitbucket',
  list: async () => listed,
  openInto: async () => ({ ok: true, ids: [] }),
  retarget: async (_id, destination) => ({ ok: true, destination })
})

test("a stack's PRs are the host's list by branch; a failed list is unavailable with its message", async () => {
  const prs = await readStackPrs(listing({ ok: true, prs: [pr(2, 'PROJ-1_1', 'MERGED'), pr(1, 'PROJ-1_1', 'OPEN'), pr(3, 'X_1')] }), 'PROJ-1')
  assert.deepEqual(prs, { kind: 'ok', host: 'Bitbucket', byBranch: { 'PROJ-1_1': byBranch('PROJ-1', [pr(1, 'PROJ-1_1', 'OPEN')])['PROJ-1_1'] } })
  assert.deepEqual(await readStackPrs(listing({ ok: false, message: '✗ boom' }), 'PROJ-1'), {
    kind: 'unavailable',
    reason: 'failed',
    host: 'Bitbucket',
    message: '✗ boom'
  })
})

test('a list the host refused for its token reads as rejected, so the panel asks to connect again', async () => {
  assert.deepEqual(await readStackPrs(listing({ ok: false, message: 'Bitbucket rejected the saved token.', rejected: true }), 'PROJ-1'), {
    kind: 'unavailable',
    reason: 'rejected',
    host: 'Bitbucket',
    message: 'Bitbucket rejected the saved token.'
  })
})
