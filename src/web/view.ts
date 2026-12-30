// Puts a page on screen by changing only what's different. Elements stay as long as their branch does, so focus, the scroll
// position and open rows survive every read, and what does move slides there.
import type { Button, StackAction } from './buttons'
import type { Result, Step } from './result'
import { WAITING, type Notice, type Page, type Pill, type Row, type Slot } from './page'

export type Handlers = {
  refresh(): void
  openLink(url: string): void
  act(action: StackAction): void
  choose(step: Step): void
  /** A row was opened or closed. */
  toggled(open: string[]): void
}

const QUICK = 160
/** How long the stand-ins take to show (panel.css): an answer before that has nothing to replace. */
const UNSEEN = 150
const PUT_AWAY: Step = { does: 'dismiss' }
/** How many rows stand in for a stack that hasn't been read. */
const STAND_INS = 3

const find = <T extends Element>(selector: string, within: ParentNode = document) => within.querySelector<T>(selector)!

export function createView(handlers: Handlers) {
  const title = find<HTMLElement>('#title')
  const subtitle = find<HTMLElement>('#subtitle')
  const refresh = find<HTMLButtonElement>('#refresh')
  const status = find<HTMLElement>('#status')
  const statusText = find<HTMLElement>('#status-text')
  const why = find<HTMLButtonElement>('#why')
  const reason = find<HTMLElement>('#reason')
  const stack = find<HTMLOListElement>('#stack')
  const notice = find<HTMLElement>('#notice')
  const leaving = find<HTMLElement>('#leaving')
  const actions = find<HTMLElement>('#actions')
  const result = find<HTMLElement>('#result')
  const template = find<HTMLTemplateElement>('#row')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

  let open = new Set<string>()
  /** Nothing moves: the person asked for that, or the page is putting back what they last saw. */
  let isStill = false
  const isCalm = () => isStill || reducedMotion.matches
  /** The stack on screen; another one takes over its rows in place, by position. */
  let shown: Slot<string> = WAITING
  let waitingSince = performance.now()
  let shownResult: Result | null = null
  const rowsShown = () => Array.from(stack.children) as HTMLElement[]

  refresh.onclick = handlers.refresh
  find<HTMLButtonElement>('#retry').onclick = handlers.refresh
  why.onclick = () => setOpen(reason, why, why.ariaExpanded !== 'true')
  document.onclick = (event) => {
    const link = (event.target as Element).closest('a')
    if (!link) return
    event.preventDefault()
    if (link.href) handlers.openLink(link.href)
  }
  actions.onclick = (event) => {
    const button = (event.target as Element).closest('button')
    if (button && button.ariaDisabled !== 'true') handlers.act(button.dataset.action as StackAction)
  }
  result.onclick = (event) => {
    const button = (event.target as Element).closest('button')
    if (!button) return
    // The close button has no number.
    handlers.choose(shownResult?.choices[Number(button.dataset.choice)] ?? PUT_AWAY)
  }
  addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && shownResult) handlers.choose(PUT_AWAY)
  })
  stack.onclick = (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('.open')
    const row = button?.closest<HTMLElement>('.row')
    if (!button || !row || row.matches('.is-base, .is-waiting')) return
    const key = row.dataset.key!
    if (!open.delete(key)) open.add(key)
    setOpen(find('.more', row), button, open.has(key))
    handlers.toggled([...open])
  }
  // Tab goes through everything; the arrows go from branch to branch.
  stack.onkeydown = (event) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    const row = (event.target as Element).closest<HTMLElement>('.row')
    if (!step || !row) return
    event.preventDefault()
    const rows = rowsShown()
    focusRow(rows[rows.indexOf(row) + step])
  }

  /** Draws at once, with nothing moving or fading. */
  function drawStill(page: Page): void {
    isStill = true
    document.body.classList.add('is-still')
    show(page)
    // The styles have to land before motion is allowed again, or it starts from the old ones.
    void document.body.offsetHeight
    document.body.classList.remove('is-still')
    isStill = false
  }

  function draw(page: Page): void {
    const isQuick = shown === WAITING && page.title !== WAITING && performance.now() - waitingSince < UNSEEN
    if (isQuick) drawStill(page)
    else show(page)
  }

  function show(page: Page): void {
    drawTitle(page)
    fill(subtitle, page.subtitle)
    drawStatus(page)
    drawActions(page.buttons)
    drawResult(page.result)
    const isNotice = !Array.isArray(page.body) && page.body !== WAITING
    drawRows(isNotice ? [] : (page.body as Row[] | typeof WAITING), page.title !== shown)
    if (isNotice) drawNotice(page.body as Notice)
    // Its button goes with it, so whoever pressed that lands on the first branch.
    else if (notice.contains(document.activeElement)) focusRow(stack.firstElementChild)
    notice.hidden = !isNotice
    if (page.title === WAITING && shown !== WAITING) waitingSince = performance.now()
    shown = page.title
  }

  function drawTitle({ title: text, ticketUrl }: Page): void {
    const link = title.querySelector('a')
    if (!ticketUrl || text === null) {
      if (link) title.replaceChildren()
      fill(title, text)
    } else if (link) {
      if (link.href !== ticketUrl) link.href = ticketUrl
      fill(link, text)
    } else {
      title.classList.remove('is-pending')
      const made = document.createElement('a')
      made.href = ticketUrl
      title.replaceChildren(made)
      fill(made, text)
    }
  }

  function drawStatus({ status: { tone, text, reason: detail }, isBusy }: Page): void {
    setData(status, 'tone', tone)
    // Read out when something's wrong, not each time a minute passes.
    statusText.ariaLive = tone === 'neutral' ? 'off' : 'polite'
    if (statusText.textContent !== text) statusText.textContent = text
    status.toggleAttribute('data-has-reason', !!detail)
    if (detail) find('p', reason).textContent = detail
    else if (why.ariaExpanded === 'true') setOpen(reason, why, false)
    // Never disabled while it checks: that would drop the focus of whoever just pressed it.
    refresh.ariaBusy = String(isBusy)
    if (isBusy) refresh.classList.add('turning')
    else if (isCalm()) refresh.classList.remove('turning')
  }
  refresh.addEventListener('animationiteration', () => {
    if (refresh.ariaBusy !== 'true') refresh.classList.remove('turning')
  })

  function drawActions(buttons: Page['buttons']): void {
    actions.classList.toggle('is-off', buttons === null)
    for (const element of Array.from(actions.children) as HTMLElement[]) {
      const button: Button | undefined = buttons === WAITING ? undefined : buttons?.find(({ action }) => action === element.dataset.action)
      // Like Refresh, it's never truly disabled: the one that was pressed keeps the focus while it runs.
      element.ariaDisabled = button && !button.blocked ? null : 'true'
      element.classList.toggle('is-running', button?.isRunning ?? false)
      element.title = button?.blocked ?? ''
      if (button) find('span', element).textContent = button.text
    }
  }

  function drawResult(next: Result | null): void {
    if (next === shownResult) return
    // One that's leaving keeps its words while it slides away.
    const hadFocus = result.contains(document.activeElement)
    shownResult = next
    result.inert = next === null
    if (next) {
      setData(result, 'tone', next.tone)
      find('h2', result).textContent = next.title
      find('.lines', result).replaceChildren(...next.lines.map((line) => make('p', line)))
      find('.choices', result).replaceChildren(
        ...next.choices.map((choice, i) => {
          const button = make('button', choice.label)
          button.dataset.choice = String(i)
          button.classList.toggle('is-risky', choice.isRisky ?? false)
          return button
        })
      )
      if (hadFocus) find<HTMLElement>('button', result).focus()
    } else if (hadFocus) refresh.focus()
    // Room to scroll the last branches out from under it.
    document.body.style.paddingBottom = next ? `${result.offsetHeight + 24}px` : ''
  }

  function drawNotice({ title: heading, text, canRetry }: Notice): void {
    fill(find('h2', notice), heading)
    fill(find('p', notice), text)
    find<HTMLButtonElement>('button', notice).hidden = !canRetry
  }

  function drawRows(body: Row[] | typeof WAITING, isOther: boolean): void {
    const isWaiting = body === WAITING
    const keys = isWaiting ? Array.from({ length: STAND_INS }, (_, i) => `waiting:${i}`) : body.map((row) => row.key)
    const before = rowsShown()
    if (before.map((row) => row.dataset.key).join() !== keys.join()) arrange(before, keys, isOther)
    if (isWaiting) rowsShown().forEach(drawStandIn)
    else body.forEach((row, i) => drawRow(stack.children[i] as HTMLElement, row))
  }

  /** Makes the rows these keys, in this order. The ones that stay slide to their place; the others fade. */
  function arrange(before: HTMLElement[], keys: string[], isOther: boolean): void {
    const tops = new Map(before.map((row) => [row, row.offsetTop]))
    const byKey = new Map(before.map((row) => [row.dataset.key, row]))
    // Another stack takes over the rows by position. The base's is laid out its own way, so it's never one of them.
    const sameKind = (row: HTMLElement | undefined, key: string) => (row?.classList.contains('is-base') === key.startsWith('default:') ? row : undefined)
    const after = keys.map((key, i) => (isOther ? sameKind(before[i], key) : byKey.get(key)) ?? newRow())
    after.forEach((row, i) => {
      if (row.dataset.key !== keys[i] && isOther) closeRow(row)
      row.dataset.key = keys[i]
      if (stack.children[i] !== row) stack.insertBefore(row, stack.children[i] ?? null)
    })
    const gone = before.filter((row) => !after.includes(row))
    const focused = gone.find((row) => row.contains(document.activeElement))
    if (focused) focusRow(after[Math.min(before.indexOf(focused), after.length - 1)])
    for (const row of gone) leave(row, tops.get(row)!)
    for (const row of after) {
      const top = tops.get(row)
      if (top === undefined) move(row, [{ opacity: 0 }, { opacity: 1 }])
      else if (top !== row.offsetTop) move(row, [{ translate: `0 ${top - row.offsetTop}px` }, { translate: '0 0' }])
    }
  }

  function newRow(): HTMLElement {
    return (template.content.cloneNode(true) as DocumentFragment).firstElementChild as HTMLElement
  }

  /** Fades a row out over the place it had, out of the others' way. */
  function leave(row: HTMLElement, top: number): void {
    row.remove()
    if (isCalm()) return
    row.inert = true
    row.style.top = `${top}px`
    leaving.append(row)
    row.animate([{ opacity: 1 }, { opacity: 0 }], { duration: QUICK, fill: 'forwards' }).onfinish = () => row.remove()
  }

  function move(row: HTMLElement, frames: Keyframe[]): void {
    if (!isCalm()) row.animate(frames, { duration: QUICK, easing: 'ease-out' })
  }

  function drawStandIn(row: HTMLElement): void {
    row.className = 'row is-waiting'
    setData(row, 'link', 'apart')
    // Its title's place depends on the name, so there's none to hold yet.
    fill(find('.title', row), null)
    for (const part of ['.name', '.detail', '.state', '.pr', '.ci']) fill(find(part, row), WAITING)
    fill(find('.number', row), null)
    setButton(row, 'Reading a branch', null)
  }

  function drawRow(element: HTMLElement, row: Row): void {
    element.classList.remove('is-waiting')
    element.classList.toggle('is-current', row.isCurrent)
    element.classList.toggle('is-faded', row.isFaded)
    element.classList.toggle('is-base', row.isBase)
    element.classList.toggle('is-off', row.isOff)
    setData(element, 'link', row.link)
    const button = find<HTMLButtonElement>('.open', element)
    button.ariaCurrent = row.isCurrent ? 'true' : null
    button.title = row.name + row.number
    fill(find('.name', element), row.name)
    fill(find('.number', element), row.number)
    fill(find('.title', element), row.title)
    fill(find('.detail', element), row.detail)
    drawPill(find('.state', element), row.state)
    drawPill(find('.pr', element), row.pr)
    drawPill(find('.ci', element), row.ci)
    drawMore(find('.more dl', element), row.more)
    setButton(element, null, row.isBase ? null : open.has(row.key))
  }

  /** A row's button. `isOpen` is null for one with nothing to open: the arrows still stop there. */
  function setButton(row: HTMLElement, label: string | null, isOpen: boolean | null): void {
    const button = find<HTMLButtonElement>('.open', row)
    button.ariaLabel = label
    button.ariaDisabled = isOpen === null ? 'true' : null
    setOpen(find('.more', row), button, isOpen === true)
    if (isOpen === null) button.ariaExpanded = null
  }

  function drawPill(element: HTMLElement, pill: Slot<Pill>): void {
    const read = pill === WAITING ? null : pill
    fill(element, pill === WAITING ? WAITING : (pill?.text ?? null))
    setData(element, 'tone', read?.tone ?? 'neutral')
    if (!(element instanceof HTMLAnchorElement)) return
    if (read?.href) {
      if (element.href !== read.href) element.href = read.href
      element.title = read.tooltip ?? ''
    } else if (element.hasAttribute('href')) {
      // Without its link it can't hold focus, so the row takes it.
      if (element === document.activeElement) focusRow(element.closest('.row'))
      element.removeAttribute('href')
      element.removeAttribute('title')
    }
  }

  function drawMore(list: HTMLElement, more: Row['more']): void {
    while (list.children.length > more.length * 2) list.lastElementChild!.remove()
    more.forEach(({ term, text }, i) => {
      if (!list.children[i * 2]) list.append(document.createElement('dt'), document.createElement('dd'))
      fill(list.children[i * 2] as HTMLElement, term)
      fill(list.children[i * 2 + 1] as HTMLElement, text)
    })
  }

  /** Changes an element's words, only when they differ. New ones in place of old ones fade in. */
  function fill(element: HTMLElement, text: Slot<string>): void {
    const isWaiting = text === WAITING
    const wasWaiting = element.classList.contains('is-pending')
    const words = text === WAITING ? '' : (text ?? '')
    if (isWaiting === wasWaiting && element.textContent === words) return
    const isNew = !element.textContent && !wasWaiting
    element.classList.toggle('is-pending', isWaiting)
    element.textContent = words
    if (!isNew && words && !isCalm()) element.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: QUICK })
  }

  function setOpen(fold: HTMLElement, button: HTMLButtonElement, isOpen: boolean): void {
    fold.classList.toggle('is-open', isOpen)
    if (button.ariaExpanded !== String(isOpen)) button.ariaExpanded = String(isOpen)
  }

  function closeRow(row: HTMLElement): void {
    const fold = row.querySelector<HTMLElement>('.more')
    if (fold) setOpen(fold, find('.open', row), false)
  }

  function focusRow(row: Element | null | undefined): void {
    row?.querySelector<HTMLElement>('.open')?.focus({ preventScroll: false })
  }

  return {
    draw,
    /** Puts back a page as it was left, at once: the same rows open, at the same place. */
    restore(page: Page, place: { open: string[]; scroll: number }): void {
      open = new Set(place.open)
      drawStill(page)
      scrollTo({ top: place.scroll, behavior: 'instant' })
    }
  }
}

function make<K extends keyof HTMLElementTagNameMap>(name: K, text: string): HTMLElementTagNameMap[K] {
  const made = document.createElement(name)
  made.textContent = text
  return made
}

function setData(element: HTMLElement, name: string, value: string): void {
  if (element.dataset[name] !== value) element.dataset[name] = value
}
