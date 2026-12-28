export interface MarginCard {
  id: string
  /** Where the marked line stands. */
  top: number
  height: number
}

const GAP = 8

/**
 * The top of each card. A card stands beside its line, or below the card
 * before it when both do not fit. The focused card stands beside its line in
 * every case, and the cards before it move up.
 */
export function layoutCards(cards: readonly MarginCard[], focused: string): number[] {
  const tops: number[] = []
  let free = -Infinity
  for (const { id, top, height } of cards) {
    const at = id === focused ? top : Math.max(top, free)
    tops.push(at)
    free = at + height + GAP
  }
  for (let index = cards.findIndex(({ id }) => id === focused) - 1; index >= 0; index -= 1) {
    tops[index] = Math.min(tops[index]!, tops[index + 1]! - GAP - cards[index]!.height)
  }
  return tops
}
