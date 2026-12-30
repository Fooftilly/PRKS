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

export interface MarginLine {
  /** The height at which the line comes from the pages. */
  from: number
  /** The height at which it meets its card. */
  to: number
}

const TRACK_FIRST = 4
const TRACK_STEP = 4
const TRACK_LAST = 18
const ALONE = 10

/**
 * The way of each line through the gutter of `width` to its card, from `left`.
 * A line rises or falls at 45 degrees. A longer way goes straight up or down
 * on a track of its own, so that lines beside each other neither meet nor cross.
 */
export function routeLines(lines: readonly MarginLine[], left: number, width: number): string[] {
  const tracks: number[] = lines.map(() => 0)
  const longest: number[] = lines.map(() => 0)
  const down = ({ from, to }: MarginLine) => to >= from
  const meet = (upper: MarginLine, lower: MarginLine) => down(upper) === down(lower)
    && (down(upper) ? upper.to > lower.from : lower.to < upper.from)
  // The line that goes down first stays outside, and so does the one that goes up last.
  for (let start = 0; start < lines.length;) {
    let end = start
    while (end + 1 < lines.length && meet(lines[end]!, lines[end + 1]!)) end += 1
    for (let index = start; index <= end; index += 1) {
      tracks[index] = down(lines[index]!) ? end - index : index - start
      longest[index] = end - start
    }
    start = end + 1
  }
  return lines.map(({ from, to }, index) => {
    const step = Math.min(TRACK_STEP, (TRACK_LAST - TRACK_FIRST) / Math.max(1, longest[index]!))
    const track = TRACK_FIRST + tracks[index]! * step
    const way = to < from ? -1 : 1
    const far = Math.abs(to - from)
    const last = width - track
    // A line without a neighbor can start to rise over the split handle.
    if (far <= (longest[index] ? last : width + ALONE)) return ['M', left, from, 'H', width - far, 'L', width, to].join(' ')
    const first = Math.min(TRACK_FIRST, far - last)
    return ['M', left, from, 'H', track - first, 'L', track, from + way * first, 'V', to - way * last, 'L', width, to].join(' ')
  })
}
