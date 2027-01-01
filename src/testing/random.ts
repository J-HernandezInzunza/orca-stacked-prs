// Random choices that come out the same for the same seed, so that a run which failed can be played again.

export type Random = { below: (count: number) => number; chance: (share: number) => boolean; pick: <T>(list: T[]) => T }

/** mulberry32: small, and even enough to pick from a list. */
export function randomFrom(seed: number): Random {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
  const below = (count: number) => Math.floor(next() * count)
  return { below, chance: (share) => next() < share, pick: (list) => list[below(list.length)] }
}

/** The fewest of `steps` found in `tries` that still fail: it leaves out halves first, then smaller and smaller parts. */
export async function shrink<T>(steps: T[], fails: (steps: T[]) => Promise<boolean>, tries: number): Promise<T[]> {
  let size = Math.ceil(steps.length / 2)
  let at = 0
  while (tries-- > 0 && steps.length > 1) {
    const fewer = [...steps.slice(0, at), ...steps.slice(at + size)]
    if (fewer.length < steps.length && (await fails(fewer))) steps = fewer
    else at += size
    if (at < steps.length) continue
    if (size === 1) break
    size = Math.ceil(size / 2)
    at = 0
  }
  return steps
}
