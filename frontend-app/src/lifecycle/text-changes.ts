export interface TextChange {
  /** Offsets in the old text. */
  readonly from: number
  readonly to: number
  readonly text: string
}

/** Above this many line pairs, the changed middle is one change. */
const MAX_LINE_PAIRS = 4_000_000

/** Lines with their break, so that joining them gives the text back. */
function linesOf(text: string): string[] {
  const lines = text.split('\n')
  const rest = lines.pop() ?? ''
  return [...lines.map((line) => line + '\n'), ...(rest ? [rest] : [])]
}

/** The part that differs between two texts, without what they share at both ends. */
function narrowed(old: string, next: string, at: number): TextChange | null {
  const shorter = Math.min(old.length, next.length)
  let start = 0
  while (start < shorter && old[start] === next[start]) start += 1
  let end = 0
  while (end < shorter - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end += 1
  if (start === old.length - end && start === next.length - end) return null
  return { from: at + start, to: at + old.length - end, text: next.slice(start, next.length - end) }
}

/** Longest common subsequence length of `a` from i and `b` from j, row by row. */
function commonLengths(a: readonly string[], b: readonly string[]): Uint32Array {
  const width = b.length + 1
  const table = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  return table
}

/**
 * The separate changes that turn `old` into `next`, last one first, so that each
 * one can be applied without moving the offsets of the others. Lines that both
 * texts share between two changes are in neither of them.
 */
export function textChanges(old: string, next: string): TextChange[] {
  const before = linesOf(old)
  const after = linesOf(next)
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1
  let tail = 0
  while (tail < Math.min(before.length, after.length) - head
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
  const a = before.slice(head, before.length - tail)
  const b = after.slice(head, after.length - tail)
  let at = before.slice(0, head).join('').length

  const changes: TextChange[] = []
  const add = (removed: readonly string[], added: readonly string[]): void => {
    const from = removed.join('')
    const change = narrowed(from, added.join(''), at)
    if (change) changes.push(change)
    at += from.length
  }
  if (a.length * b.length > MAX_LINE_PAIRS) {
    add(a, b)
    return changes
  }
  const common = commonLengths(a, b)
  const width = b.length + 1
  let i = 0
  let j = 0
  let fromI = 0
  let fromJ = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      add(a.slice(fromI, i), b.slice(fromJ, j))
      at += a[i].length
      i += 1
      j += 1
      fromI = i
      fromJ = j
    } else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) i += 1
    else j += 1
  }
  add(a.slice(fromI), b.slice(fromJ))
  return changes.reverse()
}

/** Where a place in the old text is after the changes. A place in replaced text goes to its end. */
export function placeAfter(changes: readonly TextChange[], place: number): number {
  let moved = place
  for (const { from, to, text } of changes) {
    if (from <= place) moved += text.length - (Math.min(to, place) - from)
  }
  return moved
}
