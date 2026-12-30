// Puts the close-out page on screen. Every row, with its note and its choice, has its height from the check on, so a run only
// changes marks and words.
import type { RowMark } from '../closeout-view'
import type { ClosingItem, RowChoice } from './closing-page'
import { WAITING, type Page } from './page'
import { copyOf, fill, find, setData } from './parts'
import { createRows } from './rows'

/** What stands in while it checks. */
const STAND_INS = ['heading:waiting', 'waiting:1', 'waiting:2', 'waiting:3']
const TEMPLATES: Record<ClosingItem['kind'], string> = { heading: '#closing-heading', work: '#work', choice: '#closing-choice', note: '#note', restore: '#restore' }
const MARKS: Record<RowMark, string> = { waiting: 'To do', running: 'Running', done: 'Done', failed: 'Failed', kept: 'Kept', skipped: 'Nothing to do' }

export function createClosingView(handlers: { tick(id: string, isOn: boolean): void; press(id: string): void }) {
  const summary = find<HTMLElement>('#closing-summary')
  const list = find<HTMLElement>('#closing-list')
  let items: ClosingItem[] = []
  const kindOf = (key: string) => items.find((item) => item.key === key)?.kind ?? (key.startsWith('heading:') ? 'heading' : 'work')
  const rows = createRows(list, { leaving: find('#closing-leaving'), make: (key) => copyOf(TEMPLATES[kindOf(key)]), focus: (row) => row?.querySelector<HTMLElement>('input, button')?.focus() })

  list.onchange = (event) => {
    const box = event.target as HTMLInputElement
    if (box.dataset.id) handlers.tick(box.dataset.id, box.checked)
  }
  list.onclick = (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-id]')
    if (button && button.ariaDisabled !== 'true') handlers.press(button.dataset.id!)
  }

  function drawChoice(row: HTMLElement, choice: RowChoice | null): void {
    const tick = find<HTMLElement>('.tick', row)
    const press = find<HTMLButtonElement>('.press', row)
    tick.hidden = choice?.kind !== 'tick'
    press.hidden = choice?.kind !== 'press'
    if (choice?.kind === 'tick') {
      const box = find<HTMLInputElement>('input', tick)
      setData(box, 'id', choice.id)
      if (box.checked !== choice.isOn) box.checked = choice.isOn
      box.disabled = choice.isBlocked
      fill(find('span', tick), choice.label)
    } else if (choice) {
      setData(press, 'id', choice.id)
      press.ariaDisabled = choice.isBlocked ? 'true' : null
      press.title = choice.isBlocked ? "Once Close out is done, if it's still here." : ''
      fill(press, choice.label)
    }
  }

  function drawItem(row: HTMLElement, item: ClosingItem): void {
    row.classList.remove('is-waiting')
    if (item.kind === 'note' || item.kind === 'heading') fill(find('.text', row), item.text)
    if (item.kind === 'note') return
    if (item.kind === 'restore') {
      fill(find('.text', row), `To put back what was deleted in ${item.repo}, run in its folder:`)
      return fill(find('pre', row), item.commands)
    }
    if (item.kind === 'work') {
      const mark = find<HTMLElement>('.mark', row)
      setData(mark, 'mark', item.mark)
      mark.ariaLabel = MARKS[item.mark]
      fill(find('.name', row), item.name)
      fill(find('.detail', row), item.detail)
    }
    fill(find('.why', row), item.note ?? null)
    if (item.kind !== 'heading') drawChoice(row, item.choice)
  }

  function drawStandIn(row: HTMLElement): void {
    row.classList.add('is-waiting')
    row.querySelectorAll<HTMLElement>('.text, .name, .detail').forEach((part) => fill(part, WAITING))
  }

  return {
    draw({ summary: text, items: next }: NonNullable<Page['closing']>): void {
      fill(summary, text)
      summary.title = typeof text === 'string' ? text : ''
      items = next === WAITING ? [] : next
      rows.arrange(next === WAITING ? STAND_INS : next.map(({ key }) => key))
      const elements = rows.shown()
      if (next === WAITING) elements.forEach(drawStandIn)
      else next.forEach((item, i) => drawItem(elements[i], item))
    }
  }
}
