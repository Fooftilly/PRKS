/** Colors over the text of open books, without a change of the text itself. The browser has one list of them for the whole page. */
import { HIGHLIGHT_COLORS } from '../work/highlight-meanings'

export type Ink = 'highlight' | 'comment' | 'passage' | 'found' | 'chosen'
export interface Painted {
  readonly name: string
  readonly range: Range
}

const PREFIX = 'prks-book-'
const ORDER = ['color', 'passage', 'comment', 'found', 'chosen']
const painted = new Map<object, readonly Painted[]>()
let names = new Set<string>()

const canPaint = () => typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function'

export const colorName = (color: string) => `color-${(Object.hasOwn(HIGHLIGHT_COLORS, color) ? color : '#ffcd45').slice(1)}`

export function paint(owner: object, list: readonly Painted[]): void {
  if (list.length) painted.set(owner, list)
  else painted.delete(owner)
  if (!canPaint()) return
  const all = new Map<string, Range[]>()
  for (const { name, range } of [...painted.values()].flat()) all.set(name, [...(all.get(name) ?? []), range])
  for (const name of names) if (!all.has(name)) CSS.highlights.delete(PREFIX + name)
  for (const [name, ranges] of all) {
    const made = new Highlight(...ranges)
    made.priority = ORDER.indexOf(name.split('-')[0]!)
    CSS.highlights.set(PREFIX + name, made)
  }
  names = new Set(all.keys())
}

let sheet: CSSStyleSheet | null = null
export function paintSheet(): CSSStyleSheet {
  if (!sheet) {
    sheet = new CSSStyleSheet()
    // The colors are the same on a dark page, and so are the letters on them.
    sheet.replaceSync([
      ...Object.keys(HIGHLIGHT_COLORS).map((color) => `::highlight(${PREFIX}${colorName(color)}) { background-color: ${color}; color: #0f172a; }`),
      `::highlight(${PREFIX}passage) { text-decoration: underline dotted 2px var(--book-link); }`,
      `::highlight(${PREFIX}comment) { text-decoration: underline 2px #475569; }`,
      `::highlight(${PREFIX}found) { background-color: #fde68a; color: #0f172a; }`,
      `::highlight(${PREFIX}chosen) { background-color: #fb923c; color: #0f172a; }`,
    ].join('\n'))
  }
  return sheet
}
