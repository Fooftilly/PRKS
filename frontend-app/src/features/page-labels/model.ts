/**
 * PDF page labels: the label of every page from numbering ranges, and the
 * editor's own rows. Mirrors `backend/domain/page_labels/rules.py`; both
 * give the labels in `tests/fixtures/page_label_vectors.json`.
 */
import { t } from '../../i18n'

import type { PageLabelRange, PageLabelStyle } from '../../api/page-labels'

export type { PageLabelRange, PageLabelStyle }

/** Style names; the numeral samples are not translated. */
export const STYLE_NAMES: Record<PageLabelStyle, string> = {
  decimal: '1, 2, 3',
  roman_lower: 'i, ii, iii',
  roman_upper: 'I, II, III',
  alpha_lower: 'a, b, c',
  alpha_upper: 'A, B, C',
  get none() {
    return t('pageLabels.textOnly')
  },
}

export const MAX_RANGES = 2000
export const MAX_PREFIX_CHARS = 64
export const MAX_FIRST_NUMBER = 100000

const ROMAN: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
  [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
]

function roman(number: number): string {
  let rest = number
  let out = ''
  for (const [value, text] of ROMAN) {
    while (rest >= value) {
      out += text
      rest -= value
    }
  }
  return out
}

// A PDF repeats the letter past z: a to z, then aa to zz, then aaa.
function alpha(number: number): string {
  return String.fromCharCode(97 + ((number - 1) % 26)).repeat(Math.floor((number - 1) / 26) + 1)
}

export function numeral(style: PageLabelStyle, number: number): string {
  switch (style) {
    case 'decimal': return String(number)
    case 'roman_lower': return roman(number)
    case 'roman_upper': return roman(number).toUpperCase()
    case 'alpha_lower': return alpha(number)
    case 'alpha_upper': return alpha(number).toUpperCase()
    default: return ''
  }
}

function inPageOrder(ranges: readonly PageLabelRange[]): PageLabelRange[] {
  return [...ranges].sort((a, b) => a.page_index - b.page_index)
}

/** The label of every page; `''` for a page no range labels. */
export function pageLabels(ranges: readonly PageLabelRange[], pageCount: number): string[] {
  const labels = new Array<string>(Math.max(0, pageCount)).fill('')
  const ordered = inPageOrder(ranges)
  ordered.forEach((range, at) => {
    const end = Math.min(pageCount, ordered[at + 1]?.page_index ?? pageCount)
    for (let page = range.page_index; page < end; page += 1) {
      labels[page] = range.prefix + numeral(range.style, range.first_number + page - range.page_index)
    }
  })
  return labels
}

/** The labels to show, or null when no page has one. */
export function shownLabels(ranges: readonly PageLabelRange[], pageCount: number | null): string[] | null {
  if (!pageCount) return null
  const labels = pageLabels(ranges, pageCount)
  return labels.some((label) => label.trim()) ? labels : null
}

/** An editor row. `page` is the 1-based PDF position the user types. */
export interface RangeRow {
  key: number
  page: string
  style: PageLabelStyle
  prefix: string
  first: string
}

let nextKey = 1

export function rowOf(range: PageLabelRange): RangeRow {
  return {
    key: nextKey++,
    page: String(range.page_index + 1),
    style: range.style,
    prefix: range.prefix,
    first: String(range.first_number),
  }
}

export function rowsOf(ranges: readonly PageLabelRange[]): RangeRow[] {
  return inPageOrder(ranges).map(rowOf)
}

/** What the server refuses in a prefix: controls, line and paragraph separators, lone surrogates. */
const UNSTORABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

function whole(text: string): number | null {
  return /^\d+$/.test(text.trim()) ? parseInt(text.trim(), 10) : null
}

export type RangeField = 'page' | 'prefix' | 'first'
type RangeErrors = Partial<Record<RangeField, string>>

/** Why a row cannot be saved, by row key. Empty when every row is valid. */
export function rowErrors(rows: readonly RangeRow[], pageCount: number): Map<number, RangeErrors> {
  const errors = new Map<number, RangeErrors>()
  const starts = new Map<number, number>()
  for (const row of rows) {
    const page = whole(row.page)
    const first = whole(row.first)
    const issues: RangeErrors = {}
    if (page == null || page < 1 || page > pageCount) {
      issues.page = t('pageLabels.error.page', { max: String(pageCount) })
    } else if (starts.has(page)) {
      issues.page = t('pageLabels.error.taken', { page: String(page) })
    }
    if ([...row.prefix].length > MAX_PREFIX_CHARS) {
      issues.prefix = t('pageLabels.error.prefixLong', { max: MAX_PREFIX_CHARS })
    } else if (UNSTORABLE.test(row.prefix)) {
      issues.prefix = t('pageLabels.error.prefixChars')
    }
    if (row.style !== 'none' && (first == null || first < 1 || first > MAX_FIRST_NUMBER)) {
      issues.first = t('pageLabels.error.first', { max: String(MAX_FIRST_NUMBER) })
    }
    if (issues.page || issues.prefix || issues.first) errors.set(row.key, issues)
    if (page != null && !starts.has(page)) starts.set(page, row.key)
  }
  return errors
}

/** The ranges valid rows stand for, in page order. Call only when `rowErrors` is empty. */
export function rangesOf(rows: readonly RangeRow[]): PageLabelRange[] {
  return inPageOrder(rows.map((row) => ({
    page_index: (whole(row.page) ?? 1) - 1,
    style: row.style,
    prefix: row.prefix,
    first_number: row.style === 'none' ? 1 : whole(row.first) ?? 1,
  })))
}

export function sameRanges(a: readonly PageLabelRange[], b: readonly PageLabelRange[]): boolean {
  const left = inPageOrder(a)
  const right = inPageOrder(b)
  return left.length === right.length && left.every((range, at) => {
    const other = right[at]
    return range.page_index === other.page_index && range.style === other.style
      && range.prefix === other.prefix && range.first_number === other.first_number
  })
}

/** The range that labels `pageIndex`, or null. */
function rangeAt(ranges: readonly PageLabelRange[], pageIndex: number): PageLabelRange | null {
  let found: PageLabelRange | null = null
  for (const range of inPageOrder(ranges)) {
    if (range.page_index <= pageIndex) found = range
  }
  return found
}

function without(ranges: readonly PageLabelRange[], pageIndex: number): PageLabelRange[] {
  return ranges.filter((range) => range.page_index !== pageIndex)
}

/** Printed page 1 is `pageIndex`: Arabic numbers start there. Earlier ranges stay. */
export function numberFrom(ranges: readonly PageLabelRange[], pageIndex: number): PageLabelRange[] {
  return inPageOrder([
    ...without(ranges, pageIndex),
    { page_index: pageIndex, style: 'decimal', prefix: '', first_number: 1 },
  ])
}

/**
 * `pageIndex` gets `text` as its whole label. The numbering before it goes
 * on at the next page as if this page did not count: an inserted plate.
 * Without numbering before it, the next page stays without a label.
 */
export function labelOnePage(
  ranges: readonly PageLabelRange[],
  pageIndex: number,
  text: string,
  pageCount: number,
): PageLabelRange[] {
  const before = rangeAt(ranges, pageIndex)
  const next = pageIndex + 1
  const out = without(ranges, pageIndex)
  out.push({ page_index: pageIndex, style: 'none', prefix: text, first_number: 1 })
  if (next < pageCount && !ranges.some((range) => range.page_index === next)) {
    out.push(before
      ? {
          ...before,
          page_index: next,
          first_number: before.style === 'none' ? 1 : before.first_number + pageIndex - before.page_index,
        }
      : { page_index: next, style: 'none', prefix: '', first_number: 1 })
  }
  return inPageOrder(out)
}

export interface RangeSummary {
  /** 1-based PDF positions. */
  from: number
  to: number
  first: string
  last: string
}

/** What each range labels, for the preview. A range past the last page is left out. */
export function rangeSummaries(ranges: readonly PageLabelRange[], pageCount: number): RangeSummary[] {
  const labels = pageLabels(ranges, pageCount)
  const ordered = inPageOrder(ranges).filter((range) => range.page_index < pageCount)
  const out: RangeSummary[] = []
  if (ordered.length === 0 || ordered[0].page_index > 0) {
    const to = ordered[0]?.page_index ?? pageCount
    if (to > 0) out.push({ from: 1, to, first: '', last: '' })
  }
  ordered.forEach((range, at) => {
    const end = ordered[at + 1]?.page_index ?? pageCount
    out.push({ from: range.page_index + 1, to: end, first: labels[range.page_index], last: labels[end - 1] })
  })
  return out
}

/** Labels more than one page has, with their 1-based PDF positions, in page order. */
export function duplicateLabels(labels: readonly string[]): Array<{ label: string, pages: number[] }> {
  const pages = new Map<string, number[]>()
  labels.forEach((label, at) => {
    const text = label.trim()
    if (!text) return
    const list = pages.get(text)
    if (list) list.push(at + 1)
    else pages.set(text, [at + 1])
  })
  return [...pages].filter(([, list]) => list.length > 1).map(([label, list]) => ({ label, pages: list }))
}

/** A page for people: its label with the PDF position, or the position alone. */
export function pageReference(labels: readonly string[] | null, pageNumber: number): string {
  const label = (labels?.[pageNumber - 1] ?? '').trim()
  if (!labels) return t('pageLabels.refPage', { page: String(pageNumber) })
  return label ? t('pageLabels.refLabel', { label, page: String(pageNumber) }) : t('pageLabels.refPdf', { page: String(pageNumber) })
}
