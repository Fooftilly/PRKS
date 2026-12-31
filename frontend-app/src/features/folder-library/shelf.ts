import { formatters, t } from '../../i18n'
import { numbers, seedOf } from '../../components/drawn-cover'
import type { WorkStatus } from '../../domain/work-status'

/** The order of the books on a shelf. */
const SHELF = ['Completed', 'In Progress', 'Paused', 'Planned', 'Not Started'] as const satisfies readonly WorkStatus[]
const TEXTS = {
  'Completed': 'folders.shelf.completed',
  'In Progress': 'folders.shelf.inProgress',
  'Paused': 'folders.shelf.paused',
  'Planned': 'folders.shelf.planned',
  'Not Started': 'folders.shelf.notStarted',
} as const satisfies Record<WorkStatus, string>
/** Up to this many files, each file is a book. */
const EACH = 12
const SHARES = 24

export type StatusCounts = Readonly<Record<string, number>>

export interface Shelf {
  readonly width: number
  readonly books: readonly { readonly status: WorkStatus; readonly path: string }[]
  readonly files: number
  /** The numbers, such as "2 completed, 2 in progress". */
  readonly text: string
}

/** Books for each status in the order of the shelf. Many files show shares, with at least one book for each status that exists. */
export function booksOf(counts: StatusCounts): number[] {
  const files = SHELF.map((status) => counts[status] ?? 0)
  const total = files.reduce((sum, count) => sum + count, 0)
  if (total <= EACH) return files
  const exact = files.map((count) => count / total * SHARES)
  const books = exact.map((share) => share && Math.max(1, Math.floor(share)))
  for (let left = SHARES - books.reduce((sum, count) => sum + count, 0); left !== 0; left -= Math.sign(left)) {
    const step = Math.sign(left)
    let best = -1
    for (const [i, share] of exact.entries()) {
      if (!share || (step < 0 && books[i]! < 2)) continue
      if (best < 0 || step * (share - books[i]!) > step * (exact[best]! - books[best]!)) best = i
    }
    books[best]! += step
  }
  return books
}

/** The shelf of a folder, 28 high, or null without files. The folder id gives the heights, so they stay the same. */
export function shelfOf(id: string, counts: StatusCounts): Shelf | null {
  const next = numbers(seedOf(id))
  let x = 2
  const books = booksOf(counts).map((count, i) => {
    let path = ''
    for (let book = 0; book < count; book += 1, x += 8) {
      const height = 14 + Math.floor(next() * 9)
      path += `M${x} 25v${-height}h6v${height}z`
    }
    return { status: SHELF[i]!, path }
  }).filter((group) => group.path)
  if (!books.length) return null
  return {
    width: x,
    books,
    files: SHELF.reduce((sum, status) => sum + (counts[status] ?? 0), 0),
    text: formatters().list(books.map(({ status }) => t(TEXTS[status], { count: counts[status]! })), 'unit'),
  }
}

export function addCounts(all: readonly StatusCounts[]): StatusCounts {
  const sum: Record<string, number> = {}
  for (const counts of all) for (const [status, count] of Object.entries(counts)) sum[status] = (sum[status] ?? 0) + count
  return sum
}
