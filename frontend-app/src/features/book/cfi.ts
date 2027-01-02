/** EPUB Canonical Fragment Identifiers for a marked text: `epubcfi(/6/4!/4/2,/1:5,/3:12)`. */
import type { Book } from './package'
import type { Section, TextPiece } from './section'
import { pieceAt } from './section'

const escaped = (id: string) => id.replace(/[\^[\](),;=]/g, '^$&')

/** The steps from the root of the document to an element: an element is an even number, with its id. */
function stepsTo(element: Element): string[] {
  const steps: string[] = []
  for (let one = element; one.parentElement; one = one.parentElement) {
    const step = [...one.parentElement.children].indexOf(one) * 2 + 2
    steps.unshift(one.id ? `${step}[${escaped(one.id)}]` : String(step))
  }
  return steps
}

/** The texts between two elements are one, and an odd number. */
function textStep({ source }: TextPiece, inside: number): string {
  let elements = 0
  let before = 0
  for (let node = source.previousSibling; node; node = node.previousSibling) {
    if (node.nodeType === Node.ELEMENT_NODE) elements += 1
    else if (!elements && (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE)) before += (node as Text).length
  }
  return `${elements * 2 + 1}:${before + inside}`
}

export function cfiOf(book: Pick<Book, 'spineStep' | 'sections'>, section: Section, start: number, end: number): string {
  // Only an e-book has them.
  if (!book.spineStep) return ''
  const first = pieceAt(section, start)
  const last = pieceAt(section, end - 1)
  if (!first?.source.parentElement || !last?.source.parentElement) return ''
  const from = [...stepsTo(first.source.parentElement), textStep(first, start - first.start)]
  const to = [...stepsTo(last.source.parentElement), textStep(last, end - last.start)]
  let same = 0
  while (same < Math.min(from.length, to.length) - 1 && from[same] === to[same]) same += 1
  const path = (steps: string[]) => steps.map((step) => `/${step}`).join('')
  const base = path([String(book.spineStep), String(book.sections[section.number]!.step)])
  return ['epubcfi(', base, '!', path(from.slice(0, same)), ',', path(from.slice(same)), ',', path(to.slice(same)), ')'].join('')
}

interface Step {
  readonly number: number
  readonly id: string
  readonly offset: number
}

function stepsIn(path: string): Step[] {
  return [...path.matchAll(/\/(\d+)(?:\[((?:[^\]^]|\^.)*)\])?(?::(\d+))?/g)]
    .map(([, number, id, offset]) => ({ number: Number(number), id: (id ?? '').replace(/\^(.)/g, '$1'), offset: Number(offset ?? 0) }))
}

function placeOf(section: Section, steps: Step[]): number | null {
  let element: Element = section.source.documentElement
  for (const { number, id, offset } of steps) {
    if (number % 2) {
      let node: ChildNode | null = number === 1 ? element.firstChild : element.children[(number - 1) / 2 - 1]?.nextSibling ?? null
      let left = offset
      for (; node && node.nodeType !== Node.ELEMENT_NODE; node = node.nextSibling) {
        const piece = section.pieces.find(({ source }) => source === node)
        if (!piece) continue
        const length = piece.end - piece.start
        if (left <= length) return piece.start + left
        left -= length
      }
      return null
    }
    let next = element.children[number / 2 - 1]
    // The id finds the element also where the book gained one before it.
    if (id && next?.id !== id) next = section.source.getElementById(id) ?? next
    if (!next) return null
    element = next
  }
  return null
}

/** Where a CFI of this section stands in its text, or null. */
export function placeOfCfi(section: Section, cfi: string): { start: number; end: number } | null {
  const [, inside] = /^epubcfi\([^!]*!(.*)\)$/.exec(cfi) ?? []
  if (!inside) return null
  const [base = '', from = '', to = ''] = inside.split(/(?<!\^),/)
  const start = placeOf(section, stepsIn(base + from))
  const end = placeOf(section, stepsIn(base + to))
  return start !== null && end !== null && start < end ? { start, end } : null
}
