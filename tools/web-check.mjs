// Checks in Chrome that nothing in the web panel jumps: `npm run web:check`. It plays what can happen to someone using it,
// at three sidebar widths, and watches every frame. A case fails if anything on screen changes place by itself.
//
//   npm run web:check                    # prints a table, and fails if something moved
//   npm run web:check -- --part 1/4      # plays a quarter of it: CI runs the quarters side by side
//   npm run web:check -- --shots <dir>   # takes pictures of the main states instead
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openPanel, sleep, until, withChrome } from './chrome.mjs'
import { serve } from './web-server.mjs'

/** Orca's narrowest sidebar, a usual one, and a wide one. */
const WIDTHS = [220, 380, 900]
const SLOW = 'wait=1200,2500,2500'

/**
 * Runs in the page: Chrome's own layout-shift score, and every part that isn't where it was a frame ago. A card standing
 * aside slides on purpose, so that's kept apart, by branch: its steps, and what's in the card is measured from the card.
 * So are the steps in which a state grows or shrinks to new words.
 */
function watch() {
  const PARTS = '#title, #subtitle, #refresh, #status-text, #why, .actions button, #closing-summary, .mark, .why, .tick, .press, #accounts h2, #accounts input, #accounts label, #accounts button, #owner, #owner h2, #owner button, #repairs button, .row, .name, .number, .title, .state, .detail, .pr, .ci, .text, .repo, #list .pill'
  const places = new WeakMap()
  const watched = { shift: 0, shifted: [], moved: {}, slides: {}, glides: {}, resized: {}, biggestStep: 0, animations: 0 }
  const heights = new WeakMap()
  const asides = new Map()
  const states = new Map()
  window.watched = watched
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      // Chrome counts a glide beside a state as a jump, though it starts where it was. `look` measures those itself.
      if (entry.sources.length && entry.sources.every(({ node }) => node?.matches?.('.about .detail'))) continue
      watched.shift += entry.value
      for (const { node, previousRect: from, currentRect: to } of entry.sources) {
        const said = document.querySelector('#result h2').textContent
        watched.shifted.push(`${node?.id || node?.className || node?.nodeName} from ${from.top}, ${from.height} high, to ${to.top}, ${to.height} high, at "${said}"`)
      }
    }
  }).observe({ type: 'layout-shift', buffered: true })
  const look = () => {
    watched.animations = Math.max(watched.animations, document.getAnimations().filter((animation) => animation.effect.getComputedTiming().duration > 1).length)
    for (const card of document.querySelectorAll('#stack .card')) {
      const { key } = card.parentElement.dataset
      const aside = parseFloat(getComputedStyle(card).translate) || 0
      const step = aside - (asides.get(key) ?? aside)
      asides.set(key, aside)
      if (step) (watched.slides[key] ??= []).push(Math.round(step * 10) / 10)
      const { width } = card.querySelector('.state').getBoundingClientRect()
      const change = width - (states.get(key) ?? width)
      states.set(key, width)
      if (change) (watched.glides[key] ??= []).push(Math.round(change * 10) / 10)
    }
    // Why something under it moved.
    for (const part of document.querySelectorAll('.row, #owner > *')) {
      const { height } = part.getBoundingClientRect()
      const before = heights.get(part)
      heights.set(part, height)
      if (before && height && Math.abs(height - before) >= 0.5) watched.resized[part.dataset.key ?? `owner ${part.localName}`] = `${before} to ${height}`
    }
    for (const part of document.querySelectorAll(PARTS)) {
      if (!part.checkVisibility({ visibilityProperty: true })) {
        places.delete(part)
        continue
      }
      const { left, top } = part.getBoundingClientRect()
      const card = part.closest('.card')
      const aside = card ? parseFloat(getComputedStyle(card).translate) || 0 : 0
      // What's beside a state is measured from it: the two may only move as one.
      const state = part.matches('.about .detail') ? part.previousElementSibling.getBoundingClientRect().right : 0
      const place = { left: left - (state || aside), top: part.closest('#top') ? top : top + scrollY }
      const before = places.get(part)
      places.set(part, place)
      if (!before) continue
      const step = Math.max(Math.abs(place.left - before.left), Math.abs(place.top - before.top))
      if (step < 0.5) continue
      const name = part.id ? `#${part.id}` : part.classList[0] ? `.${part.classList[0]}` : part.localName
      watched.moved[name] = Math.max(watched.moved[name] ?? 0, Math.round(step))
      watched.biggestStep = Math.max(watched.biggestStep, Math.round(step))
    }
    requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
}

/** What a case can do. */
function player(tab, url, width) {
  const { js } = tab
  const player = {
    js,
    open: (query, options) => openPanel(tab, url, query, { width, ...options }),
    /** Until the page has nothing on its way, and what moved has stopped. */
    async settle() {
      await sleep(100)
      await until(() => js('document.querySelector("#refresh").ariaBusy === "false" && !document.querySelector(".is-running")'), 'the check to end')
      await sleep(350)
    },
    async refresh(change = '') {
      await js(`${change}; document.querySelector('#refresh').click()`)
      await player.settle()
    },
    /** Presses one of the stack's buttons, from the keyboard's focus. */
    press: (action) => js(`{ const button = document.querySelector('[data-action="${action}"]'); button.focus(); button.click() }`),
    /** From here on only: what came before was someone else's case. */
    restart: () => js('Object.assign(watched, { shift: 0, shifted: [], moved: {}, slides: {}, glides: {}, resized: {}, biggestStep: 0, animations: 0 })'),
    /** Only this branch's card slid, all one way, in small steps. */
    async expectSlide(branch, way) {
      const slides = await js('watched.slides')
      const steps = slides[branch] ?? []
      const isSmooth = steps.length >= 4 && steps.every((step) => step * way >= 0 && Math.abs(step) <= 8)
      if (Object.keys(slides).join() !== branch || !isSmooth) throw new Error(`Expected only ${branch} to slide: ${JSON.stringify(slides)}`)
    },
    /** This branch's state took its new width in small steps. */
    async expectGlide(branch) {
      const steps = (await js('watched.glides'))[branch] ?? []
      if (steps.length < 4 || steps.some((step) => Math.abs(step) > 16)) throw new Error(`Expected the state of ${branch} to glide: ${JSON.stringify(steps)}`)
    },
    async expect(code, what) {
      if (!(await js(code))) throw new Error(`Expected ${what}`)
    }
  }
  return player
}

const STACK = 'stack=APP-51'
/** Runs in the page: the buttons show their whole text, and they and the result are inside the panel. */
const FITS = `[...document.querySelectorAll('#top .actions button, #result')].every((part) => {
  const { left, right, bottom } = part.getBoundingClientRect()
  return left >= 0 && right <= innerWidth && bottom <= innerHeight && part.scrollWidth <= part.clientWidth
}) && [...document.querySelectorAll('.label > span, .state, .tick span, .press, #owner button, .links .pill, .repos .pill')].every((text) => text.scrollWidth <= text.clientWidth + 1)`
/** Runs in the page: no words cut off, and every icon halfway down its button. */
const BUTTONS_FIT = `[...document.querySelectorAll('#actions button')].every((button) => {
  const words = button.querySelector('.label > span')
  const icon = [...button.querySelectorAll('path')].find((path) => path.checkVisibility())?.getBoundingClientRect()
  const { top, height } = button.getBoundingClientRect()
  return words.scrollWidth <= words.clientWidth + 1 && words.scrollHeight <= words.clientHeight + 1 && height >= 34 && (!icon || Math.abs(icon.top + icon.height / 2 - top - height / 2) < 0.6)
})`
/** Runs in the page: on every card, the dot, the name and the state are at the same places, and what's beside the state is right after it. */
const IN_LINE = `(() => {
  const places = [...document.querySelectorAll('#stack > .row:not(.is-off) .card')].map((card) => {
    const from = card.getBoundingClientRect()
    const [dot, name, state, detail] = ['.dot', '.name', '.state', '.detail'].map((part) => card.querySelector(part).getBoundingClientRect())
    const starts = [dot, name, state].map(({ left, top }) => [left - from.left, top - from.top].map(Math.round))
    return [...starts, Math.round(detail.left - state.right), Math.round(detail.top - from.top)].join(' ')
  })
  return places.length > 1 && new Set(places).size === 1
})()`
/** Runs in the page: where each button is. */
const ROWS_OF_BUTTONS = `[...document.querySelectorAll('#actions button')].map((button) => { const { left, top, width } = button.getBoundingClientRect(); return [left, top, width].map(Math.round).join(' ') }).join(', ')`
const MISFITS = `[...document.querySelectorAll('.links .pill, .repos .pill')].filter((text) => text.scrollWidth > text.clientWidth + 1).map((text) => text.textContent + ' ' + text.scrollWidth + '>' + text.clientWidth).join(', ')`
const FINISHED = 'stack=APP-38'
/** Runs in the page: how each row of the close-out page stands. */
const MARKS = `[...document.querySelectorAll('#closing .mark')].map((mark) => mark.dataset.mark).join()`
/** Runs in the page: what's cut off in the Bitbucket and Jira page. */
const ACCOUNTS_FIT = `[...document.querySelectorAll('#accounts :is(.detail, .name, .why, button span)')].filter((part) => part.checkVisibility() && (part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1)).map((part) => part.textContent).join(' | ')`
const LIST = 'stack=none'
const STACKS = `[...document.querySelectorAll('#list [data-key^="stack:"]')]`
const CASES = {
  'First open': async (p) => {
    await p.open(STACK)
    await p.settle()
  },
  'First open, slow answers': async (p) => {
    await p.open(`${STACK}&${SLOW}`)
    await p.settle()
  },
  Reopened: async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.open(`${STACK}&${SLOW}`, { isReopened: true })
    await p.expect('document.querySelectorAll(".is-pending").length === 0', 'the last stack at once')
    await p.settle()
  },
  Refresh: async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.refresh()
  },
  "PRs can't be read, then can": async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.refresh(`stage.fail['prs.get'] = 'no network'`)
    await p.expect('document.querySelector("#status").dataset.tone === "warning"', 'a warning')
    await p.expect('document.querySelector(".pr").textContent === "#303 draft"', 'the last PRs to stay')
    await p.expect('document.querySelector("#status-text").scrollHeight <= 32', 'the whole warning in two lines')
    await p.refresh('stage.fail = {}')
  },
  'PRs never read': async (p) => {
    await p.open(`${STACK}&fail=prs.get`)
    await p.settle()
  },
  "Nothing can be read, then it recovers by itself": async (p) => {
    await p.open(`${STACK}&fail=stack.get`)
    await p.settle()
    await p.expect('!document.querySelector("#retry").hidden', 'a way to try again')
    await p.js('stage.fail = {}')
    await until(() => p.js('document.querySelector("#notice").hidden'), 'the retry')
    await p.settle()
  },
  "Git can't be read on a refresh": async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.refresh(`stage.fail['stack.get'] = 'git is gone'`)
    await p.expect('document.querySelectorAll(".row").length === 4', 'the last stack to stay')
    await p.refresh('stage.fail = {}')
  },
  'Another workspace, then none on a stack': async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.js(`stage.focus('APP-42')`)
    await p.settle()
    await p.js('stage.focus(null)')
    await p.settle()
  },
  "A branch switched in a terminal": async (p) => {
    await p.open(`${STACK}&${SLOW}`)
    await p.settle()
    await p.js(`document.querySelectorAll('.open')[1].focus()`)
    // Only git knows: no event comes with it, and nothing is pressed.
    for (const [stack, count] of [['APP-42', 3], ['APP-57', 3], ['APP-51', 4]]) {
      await p.js(`stage.stack = '${stack}'`)
      await until(() => p.js(`document.querySelector('#title').textContent === '${stack}'`), `${stack} to show by itself`)
      await p.settle()
      await p.expect(`document.querySelectorAll('#stack .row').length === ${count}`, `${stack}'s branches`)
    }
    await p.expect(`document.activeElement.closest('.row') !== null`, 'the focus to stay in the stack')
  },
  'Another branch of the same stack, switched in a terminal': async (p) => {
    await p.open(STACK)
    await p.settle()
    await sleep(1500)
    await p.restart()
    await p.js(`stage.twists.add('on-the-lowest')`)
    const isFading = (row) => `document.querySelectorAll('.row')[${row}].querySelector('.here').getAnimations().some((fade) => fade.transitionProperty === 'opacity')`
    await until(() => p.js(`document.querySelectorAll('.row')[2].matches('.is-current')`), 'the lowest branch to be the current one')
    await p.expect(`${isFading(0)} && ${isFading(2)}`, "you're here to fade out on one branch and in on the other")
    await sleep(500)
    await p.expect(`getComputedStyle(document.querySelectorAll('.here')[2]).opacity === '1' && getComputedStyle(document.querySelectorAll('.here')[0]).visibility === 'hidden'`, "one you're here")
  },
  'Restacked in a terminal': async (p) => {
    await p.open(STACK)
    await p.settle()
    await sleep(1500)
    await p.restart()
    await p.js(`stage.twists.add('restacked')`)
    await until(() => p.js(`!document.querySelector('.is-off')`), 'the branch to be back on the stack')
    await sleep(500)
    await p.expectSlide('APP-51_3', -1)
  },
  'Long names': async (p) => {
    await p.open(`${STACK}&twists=long-names&${SLOW}`)
    await p.settle()
    await p.expect('document.documentElement.scrollWidth <= innerWidth', 'nothing wider than the panel')
    const isCut = '[...document.querySelectorAll(".branch")].every((name) => name.lastElementChild.getBoundingClientRect().right <= name.closest(".open").getBoundingClientRect().right)'
    await p.expect(isCut, 'long names cut before their number')
  },
  'A refresh, scrolled, with a row open and focused': async (p) => {
    await p.open(`${STACK}&twists=fourteen-branches`, { height: 420 })
    await p.settle()
    await p.js(`{ const button = document.querySelectorAll('.open')[7]; button.click(); button.focus(); scrollTo(0, 300) }`)
    await sleep(400)
    await p.restart()
    await p.refresh()
    await p.expect(`scrollY === 300 && document.activeElement === document.querySelectorAll('.open')[7]`, 'the same place and focus')
    await p.open(`${STACK}&twists=fourteen-branches&${SLOW}`, { height: 420, isReopened: true })
    await p.expect(`scrollY === 300 && document.querySelectorAll('.open')[7].ariaExpanded === 'true'`, 'the same place when reopened')
    await p.settle()
  },
  'Restack, then Push': async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.expect(`document.querySelectorAll('.is-off').length === 1 && document.querySelector('.is-off').dataset.link === 'broken'`, 'the top branch to stand aside')
    await p.restart()
    await p.press('restack')
    await sleep(200)
    await p.expect(`document.querySelector('.state').textContent === 'rebasing…'`, 'the branch to say it is rebasing')
    await p.expect(`document.querySelectorAll('#actions [aria-disabled]').length === 3`, 'the buttons to wait')
    await p.settle()
    await p.expect(`document.querySelector('#result h2').textContent === 'Restacked' && !document.querySelector('#result').inert`, 'the result')
    await p.expect(`document.activeElement.dataset.action === 'restack'`, 'the focus to stay')
    await p.expectSlide('APP-51_3', -1)
    await p.expect(`document.querySelector('.is-off') === null && document.querySelector('.row').dataset.link === 'joined'`, 'the link to be back')
    await p.expect(FITS, 'the buttons and the result to fit')
    await p.expect(BUTTONS_FIT, 'the icons to be in line')
    await p.expect(IN_LINE, 'the base to be in line with the branches')
    await p.press('push')
    await p.settle()
    await p.expect(`document.querySelector('#result').inert && document.querySelector('.state').textContent === 'in sync'`, 'a push that says no more')
  },
  'Restack on a develop that moved on, then Update and Push': async (p) => {
    const push = `document.querySelector('[data-action="push"]')`
    const isNext = (action) => p.expect(`document.querySelectorAll('.is-next').length === 1 && document.querySelector('.is-next').dataset.action === '${action}'`, `${action} to be next`)
    await p.open(`${STACK}&twists=base-moved`)
    await p.settle()
    await p.js(`window.details = new Set(); const look = () => { details.add([...document.querySelectorAll('.detail')].map((detail) => detail.textContent).join('; ')); requestAnimationFrame(look) }; look()`)
    await p.press('restack')
    await p.settle()
    await p.expect(`document.querySelector('#result .choices').textContent === 'Update from develop'`, 'Update to be what follows a Restack')
    await p.expect(`${push}.ariaDisabled === 'true' && ${push}.title === 'APP-51_1 is 1 commit behind develop. Update first.'`, 'Push to wait, and to say why')
    await isNext('update')
    await p.expect(IN_LINE, 'what is beside each state to be right after it')
    await p.press('push')
    await sleep(600)
    await p.expect(`[...document.querySelectorAll('#result .choices button')].some((button) => button.textContent === 'Push anyway')`, 'a way to push anyway')
    await p.restart()
    await p.press('update')
    await p.settle()
    await p.expectGlide('APP-51_1')
    await isNext('push')
    await p.press('push')
    await p.settle()
    await p.expect(`details.size === 1`, "what's beside the states to stay the same all along")
  },
  "A stack that isn't checked out: Restack, Push, and why not": async (p) => {
    const says = (title) => p.expect(`!document.querySelector('#result').inert && document.querySelector('#result h2').textContent === '${title}'`, title)
    await p.open(`${STACK}&twists=not-checked-out`)
    await p.settle()
    await p.expect(`!document.querySelector('.is-current') && !document.querySelector('#actions [data-action="restack"]').ariaDisabled`, 'nowhere to be, and Restack to be ready')
    await p.press('restack')
    await p.settle()
    await says('Restacked')
    await p.press('restack')
    await sleep(600)
    await says('Nothing to restack')
    await p.press('push')
    await p.settle()
    await p.press('push')
    await sleep(600)
    await says('Nothing to push')
    await p.expect(FITS, 'it to fit')
    await p.expect(`document.activeElement.dataset.action === 'push'`, 'the focus to stay')
  },
  'A Restack with the branch open': async (p) => {
    const line = (term) => p.js(`[...document.querySelectorAll('.more.is-open dt')].find((dt) => dt.textContent === '${term}').nextElementSibling.textContent`)
    await p.open(STACK)
    await p.settle()
    await p.js(`document.querySelector('.open').click()`)
    await sleep(400)
    const [place, commit] = [await line('Sits on'), await line('Last commit')]
    if (!/^APP-51_2 at [0-9a-f]{7}, not its latest$/.test(place)) throw new Error(`It sits on ${place}`)
    await p.expect(`(() => { const list = document.querySelector('.more.is-open dl'); return list.getBoundingClientRect().bottom - list.lastElementChild.getBoundingClientRect().bottom <= 14 })()`, 'nothing empty under the last line')
    await p.restart()
    await p.press('restack')
    await p.settle()
    if (!/^APP-51_2 at [0-9a-f]{7}$/.test(await line('Sits on')) || (await line('Last commit')) === commit) throw new Error('Expected the new commits, in place')
  },
  'A base with a long name': async (p) => {
    await p.open(`${STACK}&twists=long-base&${SLOW}`, { isReopened: true })
    await p.settle()
    await p.expect(BUTTONS_FIT, 'the buttons to show their words, with the icons in line')
    await p.expect(IN_LINE, 'the base to be in line with the branches')
    await p.expect(`document.querySelector('[data-action="update"]').getBoundingClientRect().bottom < document.querySelector('[data-action="restack"]').getBoundingClientRect().top || innerWidth >= 900`, 'Update to have the row to itself')
    await p.restart()
    await p.press('update')
    await p.settle()
  },
  'Widths where Update goes from its own row to a shared one': async (p) => {
    for (const width of [500, 560, 620, 700]) {
      for (const twists of ['base-moved', 'base-moved,long-base']) {
        // The first time ever, a long name is news: it can take a row of its own when it comes in. After that it's remembered.
        for (const isReopened of [false, true]) {
          await p.open(`${STACK}&twists=${twists}`, { width, isReopened })
          await p.settle()
        }
        await p.expect(BUTTONS_FIT, `the buttons to fit in ${width} px, with ${twists}`)
        const before = await p.js(ROWS_OF_BUTTONS)
        await p.press('update')
        await sleep(100)
        await p.expect(`${ROWS_OF_BUTTONS} === '${before}'`, `Updating… to keep the rows in ${width} px`)
        await p.settle()
        const { shift, shifted, moved } = await p.js('watched')
        if (shift || Object.keys(moved).length) throw new Error(`In ${width} px with ${twists}: ${JSON.stringify({ moved, shifted })}`)
      }
    }
  },
  'A conflict, handed to Claude Code': async (p) => {
    const says = (title) => until(() => p.js(`!document.querySelector('#result').inert && document.querySelector('#result h2').textContent === '${title}'`), title).then(() => sleep(300))
    await p.open(`${STACK}&twists=conflict&${SLOW}`)
    await p.settle()
    await p.press('restack')
    await says('Two branches change the same lines')
    await p.js(`document.querySelector('#result .choices button').focus(); document.querySelector('#result .choices button').click()`)
    await says('Claude Code is on the conflict')
    await p.expect(`document.querySelectorAll('#actions [aria-disabled]').length === 3`, 'the buttons to wait')
    await p.js(`stage.setClaude('waiting')`)
    await says('Claude Code needs you')
    await p.js(`stage.twists.add('restacked'); stage.setClaude('done')`)
    await says('Claude Code resolved it')
    await until(() => p.js(`document.querySelector('#stack .is-off') === null`), 'the branch to be back on the stack')
    await p.settle()
    await p.js(`document.querySelector('#result .choices button').click()`)
    await until(() => p.js(`document.querySelector('#result').inert && stage.claude === 'closed'`), 'its session to be closed')
    await sleep(400)
  },
  'Restack hits a conflict, and Push fails': async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.js(`stage.answer = { kind: 'conflict', detail: '', redo: { branches: [], steps: [], current: '' }, claude: 'missing' }`)
    await p.press('restack')
    await p.settle()
    await p.expect(`document.querySelector('#result').dataset.tone === 'danger'`, 'the conflict')
    await p.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await sleep(300)
    await p.refresh(`stage.twists.add('restacked'); stage.fail['stack.push'] = 'could not read from remote'`)
    await p.press('push')
    await p.settle()
    await p.expect(`document.querySelector('#result .lines').textContent === 'could not read from remote'`, 'why it failed')
  },
  "Push finds commits only origin has": async (p) => {
    await p.open(`${STACK}&twists=restacked`)
    await p.settle()
    await p.js(`stage.answer = { pushed: [], failed: [], held: [{ branch: 'APP-51_3', commits: ['1f3a9c2 Fix rounding'], canTake: true }] }`)
    await p.press('push')
    await p.settle()
    await p.js(`document.querySelector('#result .choices button').focus(); document.querySelector('#result .choices .is-risky').click()`)
    await p.settle()
    await p.expect(`document.querySelector('.state').textContent === 'in sync'`, 'the push')
    await p.expect(`document.activeElement.id === 'refresh'`, 'the focus to land somewhere')
  },
  'Another workspace while Restack runs': async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.press('restack')
    await sleep(150)
    await p.js(`stage.focus('APP-42')`)
    await p.settle()
    await p.expect(`document.querySelector('#result').inert`, 'nothing about the other stack')
    await p.js(`stage.focus('APP-51')`)
    await p.settle()
    await p.expect(`document.querySelector('#result h2').textContent === 'Restacked'`, 'the result where it was started')
  },
  'The list, slow answers': async (p) => {
    await p.open(`${LIST}&${SLOW}`)
    await p.settle()
    await p.expect(`${STACKS}.length === 6`, 'every recent stack')
    await p.expect(`${MISFITS} === ''`, `the pills to fit: ${await p.js(MISFITS)}`)
    await p.expect('document.documentElement.scrollWidth <= innerWidth', 'nothing wider than the panel')
    await p.expect(`document.querySelector('.is-ready').previousElementSibling.dataset.key === 'heading:In progress'`, 'a finished stack to stay where it was read')
  },
  'The list, reopened, then refreshed': async (p) => {
    await p.open(LIST)
    await p.settle()
    await p.open(`${LIST}&${SLOW}`, { isReopened: true })
    await p.expect(`${STACKS}.length === 6 && !document.querySelector('#stacks .is-pending')`, 'the last list at once')
    await p.settle()
    await p.refresh()
  },
  "The list's PRs can't be read, then can": async (p) => {
    await p.open(LIST)
    await p.settle()
    // Seen before, so Refresh has no stack left to move to the top.
    await p.open(LIST, { isReopened: true })
    await p.settle()
    await p.refresh(`stage.fail['stacks.status'] = 'no network'`)
    await p.expect(`document.querySelector('#status').dataset.tone === 'warning' && document.querySelector('#list .links .pill').textContent === 'ready to close out'`, 'a warning, and the last PRs to stay')
    await p.refresh('stage.fail = {}')
    await p.expect(`document.querySelector('#status').dataset.tone === 'neutral'`, 'the warning to go')
  },
  "The list can't be read, then recovers by itself": async (p) => {
    await p.open(`${LIST}&fail=stacks.list`)
    await p.settle()
    await p.expect('!document.querySelector("#retry").hidden', 'a way to try again')
    await p.js('stage.fail = {}')
    await until(() => p.js('document.querySelector("#notice").hidden'), 'the retry')
    await p.settle()
  },
  'Into a stack and back, from the keyboard': async (p) => {
    await p.open(LIST, { height: 300 })
    await p.settle()
    await p.js(`{ const card = document.querySelector('[data-key="stack:APP-57"] .open'); card.focus({ preventScroll: true }); scrollTo(0, 150) }`)
    await sleep(400)
    await p.js(`document.activeElement.click()`)
    await p.settle()
    await p.expect(`document.querySelector('#title').textContent === 'APP-57' && scrollY === 0 && document.activeElement.id === 'title'`, 'the stack, from its top')
    await p.js(`document.querySelector('#home').focus(); document.querySelector('#home').click()`)
    await p.settle()
    await p.expect(`scrollY === 150 && document.activeElement.closest('.row')?.dataset.key === 'stack:APP-57'`, 'the list where it was left')
  },
  'A stack opened from the list, reopened': async (p) => {
    await p.open(LIST)
    await p.settle()
    await p.js(`document.querySelector('[data-key="stack:APP-42"] .open').click()`)
    await p.settle()
    await p.open(`${LIST}&${SLOW}`, { isReopened: true })
    await p.expect(`document.querySelector('#title').textContent === 'APP-42' && !document.querySelector('.is-pending')`, 'the same stack at once')
    await p.settle()
  },
  'A branch switched in a terminal, with the list showing': async (p) => {
    await p.open(LIST)
    await p.settle()
    await p.js(`stage.stack = 'APP-51'`)
    await until(() => p.js(`document.querySelector('#title').textContent === 'APP-51'`), 'its stack to take over from the list')
    await p.settle()
    await p.js(`stage.stack = null`)
    await until(() => p.js(`document.querySelector('#title').textContent === 'All stacks'`), 'the list to come back')
    await p.settle()
  },
  "One repo's part of a stack, from the list": async (p) => {
    await p.open(LIST)
    await p.settle()
    await p.js(`document.querySelector('[data-repo="catalog"]').click()`)
    await p.settle()
    await p.expect(`document.querySelector('#title').textContent === 'APP-42' && document.querySelector('#subtitle').textContent.startsWith('catalog')`, 'the stack in that repo')
  },
  'Close out, from the check to the list': async (p) => {
    await p.open(FINISHED)
    await p.settle()
    await p.press('close-out')
    await until(() => p.js(`document.querySelector('#status-text').textContent === 'Read PRs…'`), 'the status to say what it checks')
    await p.settle()
    await p.expect(`${MARKS} === 'waiting,waiting,waiting,waiting'`, 'what it will do, and nothing done yet')
    await p.expect('document.documentElement.scrollWidth <= innerWidth && document.querySelector("#closing-summary").scrollHeight <= document.querySelector("#closing-summary").clientHeight', 'the whole summary, in the room it has')
    await p.restart()
    await p.press('run')
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,done,done' && document.querySelector('pre').textContent.split('\\n').length === 3`, 'all of it done, with how to put it back')
    await p.expect(`document.querySelector('[data-action="back"]').ariaDisabled === 'true' && document.activeElement.textContent.trim() === 'All stacks'`, 'the list to be the way on')
    await p.press('list')
    await p.settle()
    await p.expect(`document.querySelector('#title').textContent === 'All stacks'`, 'the list')
  },
  'Close out stops, then carries on': async (p) => {
    await p.open(FINISHED)
    await p.settle()
    await p.press('close-out')
    await p.settle()
    await p.js(`stage.fail['closeout.release'] = 'the folder is busy'`)
    await p.press('run')
    await p.settle()
    await p.expect(`${MARKS} === 'done,failed,waiting,waiting' && document.querySelector('#result h2').textContent === 'Close out stopped'`, 'it to stop there and say why')
    await p.expect(FITS, 'the buttons and the result to fit')
    await p.js(`stage.fail = {}; document.querySelector('#result .choices button').click()`)
    await until(() => p.js(`document.querySelector('#status-text').textContent === 'Done'`), 'the rest to be done')
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,done,done'`, 'all of it done')
  },
  'Close out, with the panel closed halfway': async (p) => {
    await p.open(FINISHED)
    await p.settle()
    await p.press('close-out')
    await p.settle()
    await p.js(`stage.wait['closeout.delete'] = 60000`)
    await p.press('run')
    await until(() => p.js(`${MARKS} === 'done,done,running,waiting'`), 'the first branch to be on its way')
    await p.open(FINISHED, { isReopened: true })
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,waiting,waiting' && document.querySelector('#result h2').textContent === 'Close out stopped'`, 'what was done, and a way on')
    await p.press('run')
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,done,done'`, 'all of it done')
  },
  "Close out's check fails, then works": async (p) => {
    await p.open(`${FINISHED}&fail=closeout.check`)
    await p.settle()
    await p.press('close-out')
    await p.settle()
    await p.expect(`!document.querySelector('#retry').hidden`, 'a way to try again')
    await p.js(`stage.fail = {}; document.querySelector('#retry').click()`)
    await p.settle()
    await p.expect(`${MARKS} === 'waiting,waiting,waiting,waiting'`, 'the plan')
  },
  'Close out with everything ticked': async (p) => {
    await p.open(`${FINISHED}&twists=one-declined`)
    await p.settle()
    await p.press('close-out')
    await p.settle()
    await p.restart()
    await p.js(`document.querySelectorAll('#closing input').forEach((box) => box.checkVisibility() && box.click())`)
    await sleep(300)
    await p.expect(`document.querySelector('#closing-summary').textContent.includes('1 workspace to remove') && document.querySelector('#closing-summary').textContent.includes('2 local')`, 'the summary to count them')
    await p.press('run')
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,done,done'`, 'all of it done')
  },
  'A kept branch, deleted anyway': async (p) => {
    await p.open(`${FINISHED}&twists=one-kept`)
    await p.settle()
    await p.press('close-out')
    await p.settle()
    await p.press('run')
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,done,kept'`, 'the branch to be kept')
    await p.js(`[...document.querySelectorAll('.press')].find((button) => button.checkVisibility()).click()`)
    await sleep(400)
    await p.expect(FITS, 'the question to fit')
    await p.js(`document.querySelector('#result .is-risky').click()`)
    await until(() => p.js(`${MARKS} === 'done,done,done,done'`), 'the branch to go')
    await p.settle()
  },
  'A shared stack, claimed and taken back': async (p) => {
    await p.open(`${FINISHED}&twists=shared&${SLOW}`)
    await p.settle()
    await p.expect(`document.querySelector('[data-action="close-out"]').ariaDisabled === 'true'`, 'Close out to wait for its owner')
    await p.js(`document.querySelector('#owner button').focus(); document.querySelector('[data-does="mine"]').click()`)
    await sleep(300)
    await p.expect(`document.querySelector('[data-action="close-out"]').ariaDisabled === null && document.activeElement.dataset.does === 'undo'`, 'Close out to be ready, and the focus on Undo')
    await p.js(`document.querySelector('[data-does="undo"]').click()`)
    await sleep(300)
    await p.js(`document.querySelector('[data-does="not-mine"]').click()`)
    await sleep(300)
    await p.expect(`document.querySelector('[data-does="forget"]').checkVisibility()`, 'a way to forget it')
    await p.expect(`document.querySelector('#owner p').scrollHeight <= document.querySelector('#owner p').clientHeight && [...document.querySelectorAll('#owner button')].every((button) => button.scrollWidth <= button.clientWidth)`, 'the words to fit')
  },
  "Someone else's stack, forgotten": async (p) => {
    await p.open(`${FINISHED}&twists=theirs`)
    await p.settle()
    await p.js(`document.querySelector('[data-does="forget"]').click()`)
    await p.settle()
    await p.expect(`${MARKS} === 'waiting,waiting,waiting' && document.querySelector('#subtitle').textContent.startsWith('Forget')`, 'what it will do, without the workspaces')
    await p.press('run')
    await p.settle()
    await p.expect(`${MARKS} === 'done,done,done'`, 'all of it done')
  },
  "A PR's target, put right": async (p) => {
    await p.open(`${STACK}&twists=wrong-target,shared&${SLOW}`)
    await p.settle()
    await p.expect(`document.querySelector('#repairs h2').textContent === "APP-51_2's PR targets the wrong branch"`, 'what is wrong')
    await p.js(`document.querySelector('#repairs button').focus(); document.querySelector('#repairs button').click()`)
    await sleep(150)
    await p.expect(`document.querySelector('#repairs button').matches('.is-running') && document.querySelectorAll('#actions [aria-disabled]').length === 3`, 'it to run, and the buttons to wait')
    await p.settle()
    await p.expect(`document.querySelector('#repairs .row') === null && document.activeElement !== document.body`, 'it to go, and the focus to land somewhere')
  },
  'A merge into the branch below, kept': async (p) => {
    await p.open(`${STACK}&twists=merged-into`)
    await p.settle()
    await p.expect(`[...document.querySelectorAll('#repairs button')].every((button) => button.scrollWidth <= button.clientWidth)`, 'the words to fit')
    await p.js(`document.querySelector('#repairs button').click()`)
    await p.settle()
    await p.expect(`document.querySelector('#result h2').textContent === 'Merge kept' && document.querySelector('#repairs .row') === null`, 'it to be done')
  },
  'Bitbucket connected from the warning, and back': async (p) => {
    await p.open(`${STACK}&twists=signed-out`)
    await p.settle()
    await p.expect(`document.querySelector('#why').textContent === 'Connect'`, 'a way to connect')
    await p.js(`document.querySelector('#why').click()`)
    await p.settle()
    await p.expect(`document.querySelector('#accounts .name').textContent === 'Not connected' && document.querySelector('#connect').ariaDisabled === 'true'`, 'nothing to send yet')
    await p.js(`{ const type = (field, text) => { field.focus(); field.value = text; field.dispatchEvent(new Event('input', { bubbles: true })) }
      type(document.querySelector('#email'), 'sam@example.com'); type(document.querySelector('#token'), 'made-up') }`)
    await p.expect(`${ACCOUNTS_FIT} === ''`, `everything to fit: ${await p.js(ACCOUNTS_FIT)}`)
    await p.js(`stage.answer = { ok: false, message: 'Bitbucket answered 401: the token is wrong.' }; document.querySelector('#connect').click()`)
    await p.settle()
    await p.expect(`document.querySelector('#token').value === '' && document.activeElement.id === 'token' && document.querySelector('#email').value === 'sam@example.com'`, 'only the token to type again')
    await p.expect(`document.querySelector('#result .lines').textContent.includes('401')`, 'why')
    await p.expect(FITS, 'the reason to fit')
    await p.js(`document.querySelector('#token').value = 'made-up'; document.querySelector('#token').dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#connect').click()`)
    await p.settle()
    await p.expect(`document.querySelector('#accounts .name').textContent === 'Connected'`, 'the account')
    await p.expect(`${ACCOUNTS_FIT} === ''`, `everything to fit: ${await p.js(ACCOUNTS_FIT)}`)
    await p.press('back')
    await p.settle()
    await p.expect(`document.querySelector('.pr').textContent === '#303 draft'`, 'the PRs')
  },
  'Bitbucket disconnected, and a Jira team': async (p) => {
    await p.open(LIST)
    await p.settle()
    await p.js(`document.querySelector('#settings').click()`)
    await p.settle()
    await p.js(`document.querySelector('#team').value = 'https://globex.atlassian.net/browse/X-1'; document.querySelector('#team').dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#save-team').click()`)
    await sleep(300)
    await p.expect(`document.querySelector('#team').value === 'globex' && document.querySelector('#save-team').ariaDisabled === 'true'`, 'the team out of the link')
    await p.js(`document.querySelector('#disconnect').click()`)
    await p.settle()
    await p.expect(`document.querySelector('#accounts .name').textContent === 'Not connected'`, 'no account')
    await p.press('back')
    await p.settle()
    await p.expect(`document.querySelector('#status-text').textContent === "Bitbucket isn't connected."`, 'the list to know')
  },
  'The theme changes': async (p) => {
    await p.open(STACK)
    await p.settle()
    await p.js(`stage.setTheme('dark')`)
    await sleep(300)
  }
}

/** The times rows do move: a branch lands and the ones under it slide up, or a finished stack goes to the top of the list. */
async function landing(p, tab, query, change) {
  await p.open(query)
  await p.settle()
  await p.restart()
  await p.refresh(change)
  const slide = await p.js('watched')
  if (!slide.biggestStep) throw new Error("The rows didn't move, or this check can't see it")
  if (Object.keys(slide.moved).some((name) => name.startsWith('#'))) throw new Error('The header moved')
  await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await p.open(query)
  await p.settle()
  if (query === STACK) {
    await p.press('restack')
    await p.settle()
  }
  await p.refresh(change)
  const calm = await p.js('watched')
  if (calm.animations) throw new Error('Something was animated with reduced motion on')
  await tab.send('Emulation.setEmulatedMedia', { features: [] })
  return slide.biggestStep
}

const LANDINGS = [
  ['A branch lands: the biggest step of its slide', STACK, `stage.twists.add('bottom-landed')`],
  ['A stack is finished: the biggest step of its slide', LIST, `stage.twists.add('APP-57-merged')`]
]

/** The main states, as pictures: what each opens, and what's done before it's taken. */
const SHOTS = {
  'first-open': ['wait=60000,0,0', () => sleep(500)],
  joined: ['twists=restacked,pushed', (p) => p.settle()],
  'base-moved': ['twists=restacked,base-moved', (p) => p.settle()],
  'long-base': ['twists=long-base', (p) => p.settle()],
  'middle-off': ['twists=middle-behind', (p) => p.settle()],
  'git-only': ['wait=60,60000,60000', () => sleep(1000)],
  stack: ['', (p) => p.settle()],
  'row-open': ['', (p) => p.settle().then(() => p.js(`document.querySelectorAll('.open')[1].click()`)).then(() => sleep(400))],
  running: ['wait=60,300,300', (p) => p.settle().then(() => p.js(`stage.wait['stack.restack'] = 60000`)).then(() => p.press('restack')).then(() => sleep(500))],
  held: ['twists=restacked', (p) => p.settle().then(() => p.js(`stage.answer = { pushed: [], failed: [], held: [{ branch: 'APP-51_3', commits: ['1f3a9c2 Fix rounding'], canTake: true }] }`)).then(() => p.press('push')).then(() => p.settle())],
  'prs-failed': ['', (p) => p.settle().then(() => p.refresh(`stage.fail['prs.get'] = 'no network'`))],
  'all-failed': ['fail=stack.get', (p) => p.settle()],
  'long-names': ['twists=long-names', (p) => p.settle()],
  list: ['stack=none', (p) => p.settle()],
  repairs: ['twists=merged-into', (p) => p.settle().then(() => p.js('scrollTo(0, 9999)')).then(() => sleep(200))],
  shared: ['twists=shared', (p) => p.settle()],
  accounts: ['twists=signed-out', (p) => p.settle().then(() => p.js(`document.querySelector('#why').click()`)).then(() => p.settle())],
  'accounts-connected': ['stack=none', (p) => p.settle().then(() => p.js(`document.querySelector('#settings').click()`)).then(() => p.settle())],
  'close-out': [`${FINISHED}&twists=one-kept`, (p) => p.settle().then(() => p.press('close-out')).then(() => p.settle())],
  'close-out-stopped': [FINISHED, (p) => p.settle().then(() => p.press('close-out')).then(() => p.settle()).then(() => p.js(`stage.fail['closeout.release'] = 'the folder is busy'`)).then(() => p.press('run')).then(() => p.settle())],
  'close-out-done': [FINISHED, (p) => p.settle().then(() => p.press('close-out')).then(() => p.settle()).then(() => p.press('run')).then(() => p.settle()).then(() => p.js('scrollTo(0, 9999)')).then(() => sleep(200))],
  'list-git-only': ['stack=none&wait=60,60000,60000', () => sleep(1000)],
  'list-here': ['', (p) => p.settle().then(() => p.js(`document.querySelector('#home').click()`)).then(() => p.settle())],
  'list-older': ['stack=none', (p) => p.settle().then(() => p.js(`document.querySelector('[data-key="older"] .open').click()`)).then(() => p.settle()).then(() => p.js('scrollTo(0, 9999)')).then(() => sleep(200))]
}

async function takeShots(tab, p, width, dir) {
  mkdirSync(dir, { recursive: true })
  for (const theme of ['light', 'dark']) {
    for (const [name, [query, prepare]] of Object.entries(SHOTS)) {
      await p.open(`${query.includes('stack=') ? '' : `${STACK}&`}${query}&theme=${theme}`, { height: 480 })
      await prepare(p)
      const { data } = await tab.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(dir, `${name}-${width}-${theme}.png`), Buffer.from(data, 'base64'))
    }
  }
}

const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null)
const shots = option('--shots')
const [part, parts] = (option('--part') ?? '1/1').split('/').map(Number)
const mine = (all) => all.filter((_, i) => i % parts === part - 1)
const { url, stop } = await serve()
let failures = 0

/** Plays this part's cases in one width. What each comes to: '0', or what went wrong. */
async function playCases(tab, p) {
  const found = {}
  for (const [name, play] of mine(Object.entries(CASES))) {
    try {
      await play(p)
      const { shift, shifted, moved, resized } = await p.js('watched')
      const changes = Object.entries(moved).map(([what, px]) => `${what} ${px}px`)
      if (changes.length) changes.push(...Object.entries(resized).map(([what, change]) => `${what} went from ${change}px`))
      // Chrome's own word on what shifted, for what the parts above don't cover.
      if (shift && !changes.length) changes.push(...new Set(shifted))
      found[name] = shift || changes.length ? `${shift.toFixed(4)} (${changes.join(', ')})` : '0'
    } catch (error) {
      found[name] = error.message
    }
    if (found[name] !== '0') failures++
  }
  for (const [name, query, change] of mine(LANDINGS)) {
    try {
      found[name] = `${await landing(p, tab, query, change)}px a frame`
    } catch (error) {
      failures++
      found[name] = error.message
    }
  }
  return found
}

const results = await Promise.all(
  WIDTHS.map((width) =>
    withChrome(async (tab) => {
      await tab.send('Page.enable')
      await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${watch})()` })
      const p = player(tab, url, width)
      return shots ? takeShots(tab, p, width, shots) : playCases(tab, p)
    })
  )
)
stop()

if (!shots) {
  console.log(`\nLayout shift, by the panel's width\n\n| | ${WIDTHS.map((width) => `${width} px`).join(' | ')} |\n|---|${'---|'.repeat(WIDTHS.length)}`)
  for (const name of Object.keys(results[0])) console.log(`| ${name} | ${results.map((found) => found[name]).join(' | ')} |`)
}
if (failures) {
  console.error(`\n${failures} went wrong.`)
  process.exitCode = 1
}
