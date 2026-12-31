import { t } from '../../i18n'

/**
 * A place in a source, as a link in a note names it after the file:
 * `[[work:W-…#page=214|page 214]]`, `[[work:W-…#t=754|12:34]]`. The form is that of
 * W3C media fragments. `page` counts the pages from 1; times are in seconds. `region` is
 * a marked part of a picture, which is found on any page: `#page=2&region=RG-…`.
 * `file` is a further file of the source: `#file=AS-…`. `section` is a part of an e-book,
 * from 1, and `at` the characters before the place in it: `#section=3&at=1200`.
 * `tour` is a tour through the pictures of the source: `#tour=PT-…`.
 */
export type SourcePlace =
  | { readonly kind: 'page'; readonly page: number; readonly region?: string }
  | { readonly kind: 'time'; readonly from: number; readonly to?: number }
  | { readonly kind: 'file'; readonly file: string }
  | { readonly kind: 'text'; readonly section: number; readonly at: number }
  | { readonly kind: 'tour'; readonly tour: string }

const PAGE = /^page=([1-9]\d{0,5})(?:&region=(RG-[0-9A-F]{32}))?$/
const FILE = /^file=(AS-[0-9A-F]{32})$/
const TOUR = /^tour=(PT-[0-9A-F]{32})$/
const TEXT = /^section=([1-9]\d{0,4})(?:&at=(\d{1,9}))?$/
const TIME = /^t=([\d:.]{1,16})(?:,([\d:.]{1,16}))?$/
const CLOCK = /^(?:(?:(\d{1,3}):)?([0-5]?\d):)?(\d{1,6}(?:\.\d{1,3})?)$/

/** The seconds of a written time such as 12:34, or null. */
export function seconds(text: string): number | null {
  const [, hours, minutes, rest] = CLOCK.exec(text) ?? []
  if (rest === undefined || (minutes !== undefined && Number(rest) >= 60)) return null
  return Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(rest)
}

/** The place after the `#` of a link, or null for a text that names none. */
export function parsePlace(fragment: string): SourcePlace | null {
  const page = PAGE.exec(fragment)
  if (page) return { kind: 'page', page: Number(page[1]), ...(page[2] ? { region: page[2] } : {}) }
  const file = FILE.exec(fragment)
  if (file) return { kind: 'file', file: file[1]! }
  const tour = TOUR.exec(fragment)
  if (tour) return { kind: 'tour', tour: tour[1]! }
  const text = TEXT.exec(fragment)
  if (text) return { kind: 'text', section: Number(text[1]), at: Number(text[2] ?? 0) }
  const time = TIME.exec(fragment)
  const from = time && seconds(time[1]!)
  if (time === null || from === null) return null
  if (time[2] === undefined) return { kind: 'time', from }
  const to = seconds(time[2])
  return to === null || to <= from ? null : { kind: 'time', from, to }
}

export function placeFragment(place: SourcePlace): string {
  if (place.kind === 'page') return `page=${place.page}${place.region ? `&region=${place.region}` : ''}`
  if (place.kind === 'file') return `file=${place.file}`
  if (place.kind === 'tour') return `tour=${place.tour}`
  if (place.kind === 'text') return `section=${place.section}&at=${place.at}`
  return `t=${place.from}${place.to === undefined ? '' : `,${place.to}`}`
}

/** 754 → 12:34, 3754 → 1:02:34. */
export function clock(time: number): string {
  const whole = Math.floor(time)
  const parts = [Math.floor(whole / 60) % 60, whole % 60].map((part) => String(part).padStart(2, '0'))
  const hours = Math.floor(whole / 3600)
  return hours ? `${hours}:${parts.join(':')}` : parts.join(':').replace(/^0/, '')
}

/** What the place is called in a text. `pageLabel` is the printed number of the page, `region` the number of the region, or the name of a place on a map or of a tour. */
export function placeLabel(place: SourcePlace, pageLabel = '', region: number | string = 0): string {
  if (typeof region === 'string') return region
  if (place.kind === 'page' && place.region) {
    return region ? t('places.region', { page: pageLabel || place.page, number: region }) : t('places.someRegion', { page: place.page })
  }
  if (place.kind === 'page') return t('places.page', { page: pageLabel || place.page })
  if (place.kind === 'file') return t('places.file')
  if (place.kind === 'tour') return t('places.tour')
  if (place.kind === 'text') return pageLabel ? t('places.page', { page: pageLabel }) : t('book.part', { number: place.section })
  return place.to === undefined ? clock(place.from) : `${clock(place.from)}–${clock(place.to)}`
}

/** The link in a note. The label can hold no bracket. */
export function placeMarkup(workId: string, place: SourcePlace, label: string): string {
  const text = label.replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' ').trim()
  return `[[work:${workId}#${placeFragment(place)}|${text}]]`
}
