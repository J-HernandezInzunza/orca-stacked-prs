// A list whose rows move only on purpose: the ones that stay slide to their new place, new ones fade in, and ones that go
// fade out where they were.
import { isCalm, QUICK } from './parts'

export type RowsOptions = {
  /** Where rows fade out, over the place they had. */
  leaving: HTMLElement
  make(key: string): HTMLElement
  focus(row: Element | null | undefined): void
}

export function createRows(list: HTMLElement, { leaving, make, focus }: RowsOptions) {
  const shown = () => Array.from(list.children) as HTMLElement[]

  /** Fades a row out over the place it had, out of the others' way. */
  function leave(row: HTMLElement, top: number): void {
    row.remove()
    if (isCalm()) return
    row.inert = true
    row.style.top = `${top}px`
    leaving.append(row)
    row.animate([{ opacity: 1 }, { opacity: 0 }], { duration: QUICK, fill: 'forwards' }).onfinish = () => row.remove()
  }

  /** Further takes a little longer, so a long way isn't a blur. */
  function move(row: HTMLElement, frames: Keyframe[], distance = 0): void {
    if (!isCalm()) row.animate(frames, { duration: Math.min(QUICK + distance / 2, 2 * QUICK), easing: 'ease-out' })
  }

  return {
    shown,
    /** Makes the rows these keys, in this order. `reuse` can hand over a row for a key that has none yet. */
    arrange(keys: string[], reuse?: (before: HTMLElement[], key: string, i: number) => HTMLElement | undefined): void {
      const before = shown()
      if (before.map((row) => row.dataset.key).join() === keys.join()) return
      const tops = new Map(before.map((row) => [row, row.offsetTop]))
      const byKey = new Map(before.map((row) => [row.dataset.key, row]))
      const after = keys.map((key, i) => (reuse ? reuse(before, key, i) : byKey.get(key)) ?? make(key))
      after.forEach((row, i) => {
        row.dataset.key = keys[i]
        if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null)
      })
      const gone = before.filter((row) => !after.includes(row))
      const focused = gone.find((row) => row.contains(document.activeElement))
      if (focused) focus(after[Math.min(before.indexOf(focused), after.length - 1)])
      for (const row of gone) leave(row, tops.get(row)!)
      for (const row of after) {
        const top = tops.get(row)
        if (top === undefined) move(row, [{ opacity: 0 }, { opacity: 1 }])
        else if (top !== row.offsetTop) move(row, [{ translate: `0 ${top - row.offsetTop}px` }, { translate: '0 0' }], Math.abs(top - row.offsetTop))
      }
    }
  }
}

/** The arrows go from row to row; Tab goes through everything. */
export function arrowKeys(list: HTMLElement, focus: (row: Element | null | undefined) => void): void {
  list.onkeydown = (event) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    const buttons = Array.from(list.querySelectorAll<HTMLElement>('.open'))
    const at = buttons.indexOf((event.target as Element).closest('.row')?.querySelector('.open') as HTMLElement)
    if (!step || at < 0) return
    event.preventDefault()
    focus(buttons[at + step]?.closest('.row'))
  }
}
