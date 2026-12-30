// Whose a stack is, and what can be said or done about it: the part under the branches of a stack that has someone else's
// commits. No DOM. Who wrote what is git's word; a claim is the person's, and only for a stack with commits of both.
import { authorSplit, ownership, type Claims } from '../stack-list'
import type { Stack } from './loader'

export type OwnerStep = 'mine' | 'not-mine' | 'undo' | 'forget'
export type Owner = {
  title: string
  text: string
  choices: { does: OwnerStep; label: string; isRisky?: boolean }[]
}

const FORGET = { does: 'forget' as const, label: 'Forget on this machine…', isRisky: true }

/** Null for a stack that's all yours. */
export function ownerOf(stack: Stack, claims: Claims): Owner | null {
  const { authors, key } = stack
  if (!authors || ownership({ key, authors }) === 'mine') return null
  const names = authors.others.map(({ name }) => name).join(', ')
  if (ownership({ key, authors }) === 'not-mine') {
    return { title: `${names}'s stack`, text: 'None of its commits are yours.', choices: [FORGET] }
  }
  const text = authorSplit(authors)
  const claim = claims[key]
  if (!claim) {
    const choices = [{ does: 'mine' as const, label: 'Mine' }, { does: 'not-mine' as const, label: 'Not mine' }]
    return { title: 'Whose stack is this?', text: `${text} Only its owner closes it out.`, choices }
  }
  const undo = { does: 'undo' as const, label: 'Undo' }
  if (claim === 'mine') return { title: 'You said this stack is yours', text, choices: [undo] }
  return { title: "You said this stack isn't yours", text, choices: [undo, FORGET] }
}
