// Reference for "Drawn covers" (design D2). Pure function: the same title and type always give the same SVG text.
// Colour comes from the document type, pattern from the title. No storage, no network, works offline.
const TYPES = {
  article: ['#dde4f6', '#33448a'], book: ['#e8dff4', '#573a8a'], phdthesis: ['#f6e2d0', '#8a4515'],
  online: ['#d8efe2', '#17613f'], report: ['#f3ecc9', '#6d5607'], video: ['#1e293b', '#e2e8f0'], other: ['#e5e9ef', '#3f4b5e'],
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

// 32-bit FNV-1a hash and a small generator, so that the picture does not depend on Math.random().
export function seedOf(text) {
  let h = 0x811c9dc5
  for (const c of String(text).normalize('NFC')) h = Math.imul(h ^ c.codePointAt(0), 0x01000193)
  return h >>> 0
}
export function generator(seed) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// The patterns use the lower part of the cover, y = 94 to 156.
const PATTERNS = [
  (r) => { const x = Math.round(30 + r() * 65); return [1, 2, 3, 4, 5, 6].map((i) => `<circle cx="${x}" cy="156" r="${i * 9}"/>`).join('') },
  () => Array.from({ length: 9 }, (_, i) => `<path d="M${i * 20 - 30} 156l46-60"/>`).join(''),
  (r, c) => { let s = ''; for (let i = 0; i < 7; i++) for (let j = 0; j < 4; j++) if (r() < 0.72) s += `<circle cx="${15 + i * 15}" cy="${101 + j * 15}" r="${[2, 3.5, 5][Math.floor(r() * 3)]}" fill="${c}" stroke="none"/>`; return s },
  () => Array.from({ length: 6 }, (_, i) => `<path d="M0 ${102 + i * 10}q15-10 30 0t30 0 30 0 30 0"/>`).join(''),
  (r) => Array.from({ length: 8 }, (_, i) => `<path d="M${14 + i * 13} 156v-${Math.round(12 + r() * 44)}" stroke-width="7" stroke-linecap="butt"/>`).join(''),
  (r) => Array.from({ length: 4 }, (_, i) => `<path d="M${Math.round(8 + r() * 42)} ${106 + i * 14}h${Math.round(30 + r() * 32)}" stroke-width="6" stroke-linecap="butt"/>`).join(''),
]

export function wrapTitle(title, width = 15, max = 4) {
  const lines = ['']
  for (let word of String(title).trim().split(/\s+/)) {
    if (word.length > width) word = word.slice(0, width - 1) + '…'
    const last = lines[lines.length - 1]
    if (!last || last.length + word.length + 1 <= width) lines[lines.length - 1] = (last + ' ' + word).trim()
    else lines.push(word)
  }
  if (lines.length <= max) return lines
  const cut = lines.slice(0, max)
  cut[max - 1] = cut[max - 1].replace(/[\s,;:.]+$/, '').slice(0, width - 1) + '…'
  return cut
}

/** @param {{title: string, credit?: string, type?: string}} file  @returns {string} SVG text, 120 × 156 */
export function drawnCover({ title, credit = '', type = 'other' }) {
  const [paper, ink] = TYPES[type] ?? TYPES.other
  const seed = seedOf(`${type}|${title}`)
  const lines = wrapTitle(title)
  const text = lines.map((l, i) => `<text x="13" y="${26 + i * 14}" font-size="12" font-weight="700">${esc(l)}</text>`).join('') +
    (credit ? `<text x="13" y="${30 + lines.length * 14}" font-size="9">${esc(credit.length > 20 ? credit.slice(0, 19) + '…' : credit)}</text>` : '')
  const art = type === 'video'
    ? [0, 1, 2, 3, 4, 5, 6].map((i) => `<path d="M${6 + i * 16} 7h8v5h-8zM${6 + i * 16} 144h8v5h-8z" fill="${ink}" fill-opacity=".45" stroke="none"/>`).join('') +
      `<circle cx="60" cy="108" r="19"/><path d="M54 99l15 9-15 9z" fill="${ink}"/>`
    : `<g stroke-opacity=".55" fill-opacity=".75">${PATTERNS[seed % PATTERNS.length](generator(seed), ink)}</g><path d="M0 0v156" stroke-width="7" stroke-linecap="butt"/>`
  return `<svg class="drawn-cover" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 156" aria-hidden="true" fill="none" stroke="${ink}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect width="120" height="156" fill="${paper}" stroke="none"/>${art}<g fill="${ink}" stroke="none" font-family="Inter, system-ui, sans-serif">${text}</g></svg>`
}

export const COVER_CSS = `
.drawn-cover { overflow: hidden; transition: transform .2s }
a:hover .drawn-cover, a:focus-visible .drawn-cover { transform: translateY(-5px) rotate(-1.2deg) }
/* Once, when the page opens. --i is the position of the card, at most 12. */
.covers-enter .drawn-cover { animation: cover-in .5s ease-out both; animation-delay: calc(var(--i) * .07s) }
@keyframes cover-in { from { transform: translateY(16px); opacity: 0 } }
@media (prefers-reduced-motion: reduce) { .drawn-cover { animation: none !important; transition: none } }
`
