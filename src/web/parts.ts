// What stack-view.ts and list-view.ts draw with: words that fade only when they change, pills, and folds.
import { WAITING, type Pill, type Slot } from './page'

export const QUICK = 160

let isStill = false
/** Nothing moves: the person asked for that, or the page is putting back what they last saw. */
export const isCalm = () => isStill || matchMedia('(prefers-reduced-motion: reduce)').matches

/** Draws at once, with nothing moving or fading. */
export function still(drawing: () => void): void {
  isStill = true
  document.body.classList.add('is-still')
  drawing()
  // The styles have to land before motion is allowed again, or it starts from the old ones.
  void document.body.offsetHeight
  document.body.classList.remove('is-still')
  isStill = false
}

export const find = <T extends Element>(selector: string, within: ParentNode = document) => within.querySelector<T>(selector)!

export function copyOf(template: string): HTMLElement {
  return (find<HTMLTemplateElement>(template).content.cloneNode(true) as DocumentFragment).firstElementChild as HTMLElement
}

/** Changes an element's words, only when they differ. New ones in place of old ones fade in. */
export function fill(element: HTMLElement, text: Slot<string>): void {
  const isWaiting = text === WAITING
  const wasWaiting = element.classList.contains('is-pending')
  const words = text === WAITING ? '' : (text ?? '')
  if (isWaiting === wasWaiting && element.textContent === words) return
  const isNew = !element.textContent && !wasWaiting
  element.classList.toggle('is-pending', isWaiting)
  element.textContent = words
  if (!isNew && words && !isCalm()) element.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: QUICK })
}

export function fillPill(element: HTMLElement, pill: Slot<Pill>): void {
  fill(element, pill === WAITING ? WAITING : (pill?.text ?? null))
  setData(element, 'tone', pill === WAITING ? 'neutral' : (pill?.tone ?? 'neutral'))
}

export function setOpen(fold: HTMLElement, button: HTMLButtonElement, isOpen: boolean): void {
  fold.classList.toggle('is-open', isOpen)
  if (button.ariaExpanded !== String(isOpen)) button.ariaExpanded = String(isOpen)
}

export function setData(element: HTMLElement, name: string, value: string): void {
  if (element.dataset[name] !== value) element.dataset[name] = value
}
