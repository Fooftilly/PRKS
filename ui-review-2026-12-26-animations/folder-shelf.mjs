// Reference for "Small shelf for each folder" (design D3). Returns SVG text for the counts of one folder.
import { generator, seedOf } from './drawn-cover.mjs'
export const STATUSES = ['completed', 'inProgress', 'paused', 'planned', 'notStarted']
const FILLED = new Set(['completed', 'inProgress'])

/** One book for each file up to 12 files; from 13 files on 24 books that show shares. Every status that exists gets at least one book. */
export function booksOf(counts, single = 12, total = 24) {
  const c = STATUSES.map((s) => counts[s] ?? 0)
  const n = c.reduce((a, b) => a + b, 0)
  if (n <= single) return c
  const exact = c.map((v) => (v / n) * total)
  const books = exact.map((v, i) => (c[i] ? Math.max(1, Math.floor(v)) : 0))
  let left = total - books.reduce((a, b) => a + b, 0)
  while (left !== 0) {
    const step = Math.sign(left)
    const i = exact.map((v, k) => [step * (v - books[k]), k]).filter(([, k]) => c[k] && (step > 0 || books[k] > 1)).sort((a, b) => b[0] - a[0])[0][1]
    books[i] += step
    left -= step
  }
  return books
}

/** @param {string} id stable folder id, so that the heights of the books stay the same */
export function folderShelf(id, counts) {
  const r = generator(seedOf(id))
  let x = 2
  let k = 0
  let s = ''
  booksOf(counts).forEach((n, i) => {
    for (let j = 0; j < n; j++, k++, x += 8) {
      const h = 14 + Math.floor(r() * 9)
      const colour = `var(--status-${STATUSES[i]})`
      s += `<rect class="folder-shelf__book" style="--i:${k}" x="${x}" y="${25 - h}" width="6" height="${h}" fill="${FILLED.has(STATUSES[i]) ? colour : 'none'}" stroke="${colour}"/>`
    }
  })
  return `<svg class="folder-shelf" xmlns="http://www.w3.org/2000/svg" width="196" height="28" viewBox="0 0 196 28" fill="none" stroke-width="1.5" aria-hidden="true">${s}<path d="M0 26h${x}" stroke="currentColor"/></svg>`
}

export const SHELF_CSS = `
.folder-shelf__book { transform-box: fill-box; transform-origin: 50% 100% }
/* Once, when the page opens. */
.shelves-enter .folder-shelf__book { animation: book-up .45s ease-out both; animation-delay: calc(var(--i) * .03s) }
@keyframes book-up { from { transform: scaleY(0) } }
@media (prefers-reduced-motion: reduce) { .folder-shelf__book { animation: none !important } }
`
