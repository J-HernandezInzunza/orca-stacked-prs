// Puts a page on screen by changing only what's different. Elements stay as long as their branch does, so focus, the scroll
// position and open rows survive every read, and what does move slides there. The list of every stack is list-view.ts's.
import { createAccountsView } from './accounts-view'
import type { ButtonAction } from './buttons'
import { createClosingView } from './closing-view'
import { createListView } from './list-view'
import { WAITING, type Notice, type Page, type Pill, type Row, type Slot } from './page'
import { copyOf, fill, fillPill, find, isCalm, QUICK, setData, setOpen, still } from './parts'
import type { ClosingStep, Result, Step } from './result'
import type { OwnerStep } from './owner'
import type { Repair } from './repairs'
import { arrowKeys, createRows } from './rows'

export type Handlers = {
  refresh(): void
  openLink(url: string): void
  act(action: ButtonAction): void
  choose(step: Step | ClosingStep): void
  /** On the close-out page: ticks a choice, or presses one that asks first. */
  tick(id: string, isOn: boolean): void
  press(id: string): void
  /** Says whose the stack is, or forgets it. */
  own(step: OwnerStep): void
  /** Goes to the Bitbucket and Jira page, and what can be done there. */
  showAccounts(): void
  connect(email: string, token: string): Promise<boolean>
  disconnect(): void
  saveTeam(typed: string): Promise<boolean>
  /** Goes to the list of every stack. */
  showList(): void
  openStack(stack: string, repo?: string): void
  showOlder(isOpen: boolean): void
  /** A row was opened or closed. */
  toggled(open: string[]): void
}

/** How long the stand-ins take to show (panel.css): an answer before that has nothing to replace. */
const UNSEEN = 150
const PUT_AWAY: Step = { does: 'dismiss' }
/** How many rows stand in for a stack that hasn't been read. */
const STAND_INS = 3

/** `updateRoom` is what Update keeps room for until its base is known. */
export function createView(handlers: Handlers, updateRoom: string) {
  setData(find<HTMLElement>('[data-action="update"] .label'), 'widest', updateRoom)
  const title = find<HTMLElement>('#title')
  const subtitle = find<HTMLElement>('#subtitle')
  const refresh = find<HTMLButtonElement>('#refresh')
  const home = find<HTMLButtonElement>('#home')
  const settings = find<HTMLButtonElement>('#settings')
  const pages: Record<Page['place'], HTMLElement> = { stack: find('#branches'), list: find('#stacks'), closing: find('#closing'), accounts: find('#accounts') }
  /** The list has no buttons of its own. */
  const bars: Partial<Record<Page['place'], HTMLElement>> = { stack: find<HTMLElement>('#actions'), closing: find<HTMLElement>('#closing-actions'), accounts: find<HTMLElement>('#accounts-actions') }
  const status = find<HTMLElement>('#status')
  const statusText = find<HTMLElement>('#status-text')
  const why = find<HTMLButtonElement>('#why')
  const reason = find<HTMLElement>('#reason')
  const stack = find<HTMLOListElement>('#stack')
  const notice = find<HTMLElement>('#notice')
  const nextStep = find<HTMLElement>('#next')
  const owner = find<HTMLElement>('#owner')
  const repairList = find<HTMLElement>('#repairs')
  const repairs = createRows(repairList, { leaving: find('#repairs-leaving'), make: () => copyOf('#repair'), focus: (row) => (row?.querySelector('button') ?? refresh).focus() })
  let shownRepairs: Repair[] = []
  const result = find<HTMLElement>('#result')
  const list = createListView({ open: handlers.openStack, showOlder: handlers.showOlder })
  const accounts = createAccountsView(handlers)
  const closing = createClosingView({ tick: handlers.tick, press: handlers.press })
  const rows = createRows(stack, { leaving: find('#leaving'), make: () => copyOf('#row'), focus: focusRow })

  let open = new Set<string>()
  /** The stack on screen; another one takes over its rows in place, by position. */
  let shown: Slot<string> = WAITING
  let shownPlace: Page['place'] | null = null
  /** Stand-ins are showing, since when. */
  let isWaiting = true
  let waitingSince = performance.now()
  let shownResult: Result | null = null
  /** The last one is still sliding away. */
  let isLeaving = false
  /** The result had the focus, so its next words or Refresh get it. */
  let hadFocus = false

  refresh.onclick = handlers.refresh
  home.onclick = handlers.showList
  find<HTMLButtonElement>('#retry').onclick = handlers.refresh
  settings.onclick = handlers.showAccounts
  why.onclick = () => (why.dataset.does === 'connect' ? handlers.showAccounts() : setOpen(reason, why, why.ariaExpanded !== 'true'))
  document.onclick = (event) => {
    const link = (event.target as Element).closest('a')
    if (!link) return
    event.preventDefault()
    if (link.href) handlers.openLink(link.href)
  }
  find<HTMLElement>('#top').onclick = (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]')
    if (button && (button.ariaDisabled !== 'true' || 'canAsk' in button.dataset)) handlers.act(button.dataset.action as ButtonAction)
  }
  owner.onclick = (event) => {
    const button = (event.target as Element).closest('button')
    if (button) handlers.own(button.dataset.does as OwnerStep)
  }
  repairList.onclick = (event) => {
    const button = (event.target as Element).closest('button')
    const repair = shownRepairs.find(({ key }) => key === button?.closest<HTMLElement>('.row')?.dataset.key)
    if (repair && button?.ariaDisabled !== 'true') handlers.choose(repair.choices[Number(button!.dataset.does)].step)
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
  arrowKeys(stack, focusRow)

  function draw(page: Page): void {
    const isQuick = isWaiting && !isStandIn(page) && performance.now() - waitingSince < UNSEEN
    if (isQuick) still(() => show(page))
    else show(page)
  }

  function show(page: Page): void {
    drawTitle(page)
    fill(subtitle, page.subtitle)
    drawStatus(page)
    const bar = bars[page.place]
    if (bar) drawActions(bar, page.buttons)
    drawResult(page.result)
    // They share a place: the list is where the settings are found, and the way there from everywhere else.
    home.hidden = page.place === 'list'
    settings.hidden = !home.hidden
    for (const [place, element] of Object.entries(bars)) element.hidden = place !== page.place
    for (const [place, element] of Object.entries(pages)) element.hidden = place !== page.place
    const isNotice = !Array.isArray(page.body) && page.body !== WAITING
    if (page.items) list.draw(page.items)
    if (page.closing) closing.draw(page.closing)
    if (page.accounts) accounts.draw(page.accounts)
    nextStep.hidden = !page.next
    if (page.next) fill(nextStep, page.next)
    if (typeof page.next === 'string') nextStep.title = page.next
    drawOwner(page.owner)
    drawRepairs(page.repairs ?? [])
    if (page.place === 'stack') drawRows(isNotice ? [] : (page.body as Row[] | typeof WAITING), page.title !== shown || isWaiting)
    if (isNotice) drawNotice(page.body as Notice)
    // Its button goes with it, so whoever pressed that lands on the first branch.
    else if (notice.contains(document.activeElement)) focusRow(pages[page.place].querySelector('.row:has(.open)'))
    notice.hidden = !isNotice
    if (isStandIn(page) && !isWaiting) waitingSince = performance.now()
    isWaiting = isStandIn(page)
    shown = page.title
    shownPlace = page.place
  }

  const isStandIn = (page: Page) => page.body === WAITING || page.items === WAITING || page.closing?.items === WAITING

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

  function drawStatus({ status: { tone, text, reason: detail, canConnect }, isBusy, isSettled }: Page): void {
    setData(status, 'tone', tone)
    // Read out when something's wrong, not each time a minute passes.
    statusText.ariaLive = tone === 'neutral' ? 'off' : 'polite'
    if (statusText.textContent !== text) statusText.textContent = text
    status.toggleAttribute('data-has-reason', !!detail || !!canConnect)
    setData(why, 'does', canConnect ? 'connect' : 'explain')
    why.textContent = canConnect ? 'Connect' : 'Why?'
    if (detail && !canConnect) find('p', reason).textContent = detail
    else if (why.ariaExpanded === 'true') setOpen(reason, why, false)
    // Never disabled while it checks: that would drop the focus of whoever just pressed it.
    refresh.ariaBusy = String(isBusy)
    refresh.ariaDisabled = isSettled ? 'true' : null
    if (isBusy) refresh.classList.add('turning')
    else if (isCalm()) refresh.classList.remove('turning')
  }
  refresh.addEventListener('animationiteration', () => {
    if (refresh.ariaBusy !== 'true') refresh.classList.remove('turning')
  })

  /** At the page's end, so nothing makes way when it's drawn. Its buttons keep their places, and so the focus. */
  function drawOwner(next: Page['owner']): void {
    owner.hidden = !next
    if (next) drawPart(owner, next, (choice) => choice.does)
  }

  function drawRepairs(next: Repair[]): void {
    repairs.arrange(next.map(({ key }) => key))
    shownRepairs = next
    for (const [i, row] of repairs.shown().entries()) {
      drawPart(row, next[i], (_, at) => String(at))
      for (const [at, button] of Array.from(row.querySelectorAll('button')).entries()) {
        button.classList.toggle('is-running', !!next[i].choices[at]?.isRunning)
        button.ariaDisabled = next[i].choices[at]?.isBlocked ? 'true' : null
      }
    }
  }

  function drawPart<C extends { label: string; isRisky?: boolean }>(part: HTMLElement, { title, text, choices }: { title: string; text: string; choices: C[] }, nameOf: (choice: C, i: number) => string): void {
    fill(find('h2', part), title)
    fill(find('p', part), text)
    for (const [i, button] of Array.from(part.querySelectorAll('button')).entries()) {
      const choice = choices[i]
      button.hidden = !choice
      if (!choice) continue
      setData(button, 'does', nameOf(choice, i))
      button.classList.toggle('is-risky', !!choice.isRisky)
      fill(button, choice.label)
    }
  }

  /** Each button has a place, and what's in it can change: Close out takes over Update's. */
  function drawActions(places: HTMLElement, buttons: Page['buttons']): void {
    places.classList.toggle('is-off', buttons === null)
    for (const [i, element] of Array.from(places.querySelectorAll('button')).entries()) {
      const button = buttons === WAITING ? undefined : buttons?.[i]
      if (button) setData(element, 'action', button.action)
      // Like Refresh, it's never truly disabled: the one that was pressed keeps the focus while it runs.
      element.ariaDisabled = button && !button.blocked ? null : 'true'
      element.classList.toggle('is-running', button?.isRunning ?? false)
      element.title = button?.blocked ?? ''
      if (!button) continue
      element.toggleAttribute('data-can-ask', !!button.canAsk)
      element.classList.toggle('is-next', button.isNext)
      const label = find<HTMLElement>('.label', element)
      if (button.widest) setData(label, 'widest', button.widest)
      find('span', label).textContent = button.text
    }
  }

  /** Other news slides in once the last has slid away, since it's rarely as tall. */
  function drawResult(next: Result | null): void {
    if (next === shownResult) return
    hadFocus ||= result.contains(document.activeElement)
    const isOther = !!shownResult && !!next && (isLeaving || shownResult.title !== next.title)
    shownResult = next
    if (!isOther || isCalm()) return putResult(next)
    // Once it's gone, whatever is the news by then comes in.
    if (isLeaving) return
    isLeaving = true
    result.inert = true
    void Promise.allSettled(result.getAnimations().map((slide) => slide.finished)).then(() => isLeaving && putResult(shownResult))
  }

  function putResult(next: Result | null): void {
    isLeaving = false
    // One that's leaving keeps its words while it slides away.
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
    hadFocus = false
    // Room to scroll the last branches out from under it.
    document.body.style.paddingBottom = next ? `${result.offsetHeight + 24}px` : ''
  }

  function drawNotice({ title: heading, text, canRetry }: Notice): void {
    fill(find('h2', notice), heading)
    fill(find('p', notice), text)
    find<HTMLButtonElement>('button', notice).hidden = !canRetry
  }

  /** Another stack takes over the rows by position. The base's is laid out its own way, so it's never one of them. */
  function takeOver(before: HTMLElement[], key: string, i: number): HTMLElement | undefined {
    const row = before[i]
    if (!row || row.classList.contains('is-base') !== key.startsWith('default:')) return
    if (row.dataset.key !== key) closeRow(row)
    return row
  }

  function drawRows(body: Row[] | typeof WAITING, isOther: boolean): void {
    const keys = body === WAITING ? Array.from({ length: STAND_INS }, (_, i) => `waiting:${i}`) : body.map((row) => row.key)
    rows.arrange(keys, isOther ? takeOver : undefined)
    const elements = rows.shown()
    if (body === WAITING) elements.forEach(drawStandIn)
    else body.forEach((row, i) => drawRow(elements[i], row))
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
    fillPill(find('.state', element), row.state)
    drawLink(find('.pr', element), row.pr)
    drawLink(find('.ci', element), row.ci)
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

  /** A pill that may open its PR or build. */
  function drawLink(element: HTMLAnchorElement, pill: Slot<Pill>): void {
    fillPill(element, pill)
    const read = pill === WAITING ? null : pill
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

  function closeRow(row: HTMLElement): void {
    const fold = row.querySelector<HTMLElement>('.more')
    if (fold) setOpen(fold, find('.open', row), false)
  }

  function focusRow(row: Element | null | undefined): void {
    row?.querySelector<HTMLElement>('.open')?.focus({ preventScroll: false })
  }

  return {
    draw,
    /** Goes to a page as it was left, at once: the same rows open, at the same place. */
    enter(page: Page, place: { open: string[]; scroll: number }): void {
      // Stand-ins that nobody has seen yet have nothing to fade from.
      const isSeen = !isWaiting || performance.now() - waitingSince >= UNSEEN
      const isTurn = isSeen && shownPlace !== page.place
      const left = shown
      const hadFocus = document.activeElement !== document.body
      open = new Set(place.open)
      still(() => show(page))
      scrollTo({ top: place.scroll, behavior: 'instant' })
      if (!isTurn) return
      if (!isCalm()) pages[page.place].animate([{ opacity: 0 }, { opacity: 1 }], { duration: QUICK })
      if (!hadFocus) return
      if (page.place === 'list' && typeof left === 'string') list.focus(left)
      else title.focus()
    }
  }
}

function make<K extends keyof HTMLElementTagNameMap>(name: K, text: string): HTMLElementTagNameMap[K] {
  const made = document.createElement(name)
  made.textContent = text
  return made
}
