// Puts the list of every stack on screen. A card's height comes from git alone, so nothing moves when its PRs arrive.
import type { ListItem } from './list-page'
import { WAITING } from './page'
import { copyOf, fill, fillPill, find, setData } from './parts'
import { arrowKeys, createRows } from './rows'

type Card = Extract<ListItem, { kind: 'stack' }>

/** What stands in for a list that hasn't been read: a heading and a few cards. */
const STAND_INS = ['heading:waiting', 'waiting:1', 'waiting:2', 'waiting:3']
const TEMPLATES: Record<ListItem['kind'], string> = { stack: '#card', heading: '#heading', older: '#older', note: '#note' }

export function createListView(handlers: { open(stack: string, repo?: string): void; showOlder(isOpen: boolean): void }) {
  const list = find<HTMLElement>('#list')
  const focusRow = (row: Element | null | undefined, options?: FocusOptions) => row?.querySelector<HTMLElement>('.open')?.focus(options)
  let items: ListItem[] = []
  const kindOf = (key: string) => items.find((item) => item.key === key)?.kind ?? (key.startsWith('heading:') ? 'heading' : 'stack')
  const rows = createRows(list, { leaving: find('#cards-leaving'), make: (key) => copyOf(TEMPLATES[kindOf(key)]), focus: (row) => focusRow(row) })

  arrowKeys(list, (row) => focusRow(row))
  list.onclick = (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button')
    const item = items.find(({ key }) => key === button?.closest<HTMLElement>('.row')?.dataset.key)
    if (item?.kind === 'stack') handlers.open(item.stack, button?.dataset.repo)
    if (item?.kind === 'older') handlers.showOlder(!item.isOpen)
  }

  function drawStandIn(row: HTMLElement): void {
    const heading = row.querySelector<HTMLElement>('h2')
    if (heading) return fill(heading, WAITING)
    row.classList.add('is-waiting')
    row.querySelectorAll<HTMLElement>('.name, .detail, .links .pill').forEach((part) => fill(part, WAITING))
    const button = find<HTMLButtonElement>('.open', row)
    button.ariaLabel = 'Reading a stack'
    button.ariaDisabled = 'true'
  }

  function drawCard(row: HTMLElement, card: Card): void {
    row.classList.toggle('is-current', card.isCurrent)
    row.classList.toggle('is-ready', card.isReady)
    const button = find<HTMLButtonElement>('.open', row)
    button.ariaCurrent = card.isCurrent ? 'true' : null
    button.title = card.detail
    fill(find('.name', row), card.stack)
    fill(find('.detail', row), card.detail)
    row.querySelectorAll<HTMLElement>('.links .pill').forEach((pill, i) => {
      const read = card.pills[i]
      fillPill(pill, read)
      pill.title = read === WAITING ? '' : (read?.tooltip ?? '')
    })
    const repos = find<HTMLElement>('.repos', row)
    while (repos.children.length > card.repos.length) repos.lastElementChild!.remove()
    card.repos.forEach((repo, i) => {
      const line = (repos.children[i] ?? repos.appendChild(copyOf('#repo'))) as HTMLElement
      setData(find('button', line), 'repo', repo.name)
      fill(find('.repo', line), repo.name)
      fill(find('.detail', line), repo.detail)
      const pill = find<HTMLElement>('.pill', line)
      fillPill(pill, repo.pill)
      pill.title = repo.pill === WAITING ? '' : (repo.pill?.tooltip ?? '')
    })
  }

  return {
    draw(next: ListItem[] | typeof WAITING): void {
      items = next === WAITING ? [] : next
      rows.arrange(next === WAITING ? STAND_INS : next.map((item) => item.key))
      const elements = rows.shown()
      if (next === WAITING) return elements.forEach(drawStandIn)
      next.forEach((item, i) => {
        if (item.kind === 'stack') return drawCard(elements[i], item)
        fill(find('.text', elements[i]), item.text)
        if (item.kind === 'older') find<HTMLButtonElement>('.open', elements[i]).ariaExpanded = String(item.isOpen)
      })
    },
    /** The list is put back where it was left, so this doesn't scroll. */
    focus: (stack: string) => focusRow(list.querySelector(`[data-key="${CSS.escape(`stack:${stack}`)}"]`), { preventScroll: true })
  }
}
