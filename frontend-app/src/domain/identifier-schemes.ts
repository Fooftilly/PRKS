/**
 * Which service an address or a number belongs to, whether it is well formed,
 * and its one spelling. The rules come from the server's `schemes.json`
 * through `scripts/write_sources.py`. `backend/domain/identifiers/schemes.py`
 * describes them, and `tests/fixtures/identifiers.json` checks both sides.
 */
import type { MessageKey } from '../i18n'
import { SCHEMES } from './generated/identifier-schemes'
import { isbn13 } from './identifiers'

export type SchemeKey = (typeof SCHEMES)[number]['key']
/** `web` is an address of no known service. `recognize` never answers it. */
export type ServiceKey = SchemeKey | 'web'

export interface ServiceNumber {
  service: SchemeKey
  number: string
}

interface Scheme {
  readonly key: SchemeKey
  readonly for: 'person' | 'file'
  readonly pattern: string
  readonly address: string
  readonly addresses: readonly { readonly at: string; readonly id: string; readonly query: string }[]
  readonly labels: readonly string[]
  readonly bare: string
  readonly check: string
}

const schemes: readonly Scheme[] = SCHEMES

export const SERVICE_NAMES = {
  doi: 'identifierServices.doi',
  arxiv: 'identifierServices.arxiv',
  isbn: 'identifierServices.isbn',
  wikipedia: 'identifierServices.wikipedia',
  wikidata: 'identifierServices.wikidata',
  sep: 'identifierServices.sep',
  iep: 'identifierServices.iep',
  philpeople: 'identifierServices.philpeople',
  orcid: 'identifierServices.orcid',
  isni: 'identifierServices.isni',
  openalex: 'identifierServices.openalex',
  semantic_scholar: 'identifierServices.semanticScholar',
  google_scholar: 'identifierServices.googleScholar',
  viaf: 'identifierServices.viaf',
  loc: 'identifierServices.loc',
  web: 'identifierServices.web',
} as const satisfies Record<ServiceKey, MessageKey>

export const servicesFor = (kind: 'person' | 'file'): ServiceKey[] =>
  [...schemes.filter(scheme => scheme.for === kind).map(({ key }): ServiceKey => key), ...(kind === 'person' ? ['web' as const] : [])]

/** Counted in whole signs, as the server counts. */
const MAX_CHARS = 2048
/** Controls, lone surrogates, and signs that are invisible or turn the direction of text. */
const HIDDEN = /[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|\p{Surrogate}/u
const SPACES = ' \t\r\n\u00a0'
const SEPARATORS = /[- \u00a0\u2010-\u2015]/g
const ADDRESS = /^(?:https?:\/\/)?([A-Za-z0-9.-]+)(?::(?:80|443))?\/([^?#\\]*)(?:\?([^#]*))?(?:#.*)?$/i
const WEB = /^(https?):\/\/([^/?#@\\:[\]<>^|%\s.]+(?:\.[^/?#@\\:[\]<>^|%\s.]+)*\.?)(:[0-9]{1,5})?([/?#]\S*)?$/i
/** A host that ends like this is an IPv4 address or, for a browser, no address at all. */
const NUMERIC = /(?:^|\.)(?:[0-9]+|0x[0-9a-f]*)\.?$/
const BYTE = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
const IPV4 = new RegExp(`^${BYTE}(?:\\.${BYTE}){3}\\.?$`)

/** A browser opens another path than such an address names. */
const STEP = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i
/** A browser would leave out a part `.` or `..` of a path, so the slash before it is no separator. */
const SEPARATOR = /%2F(?!\.\.?(?:%2F|$))/g

const whole = (pattern: string, text: string) => new RegExp(`^(?:${pattern})$`, 'u').exec(text)
const lower = (text: string) => text.replace(/[A-Z]+/g, letters => letters.toLowerCase())
const upper = (text: string) => text.replace(/[a-z]+/g, letters => letters.toUpperCase())

/** `text` without space at its ends; '' when it can be no identifier. */
function clean(text: string): string {
  if (text.length > 2 * MAX_CHARS || [...text].length > MAX_CHARS) return ''
  let [start, end] = [0, text.length]
  while (start < end && SPACES.includes(text[start]!)) start += 1
  while (end > start && SPACES.includes(text[end - 1]!)) end -= 1
  const kept = text.slice(start, end)
  return HIDDEN.test(kept) ? '' : kept
}

/** `text` percent-decoded once; '' when that is no text or hides a sign. */
function decoded(text: string): string {
  try {
    const plain = decodeURIComponent(text)
    return HIDDEN.test(plain) ? '' : plain
  } catch {
    return ''
  }
}

function field(query: string, name: string): string {
  const part = query.split('&').find(one => one.split('=', 1)[0] === name)
  return part ? decoded(part.slice(name.length + 1).replaceAll('+', ' ')) : ''
}

const digitsOf = (text: string) => upper(text.replace(SEPARATORS, ''))

function isbn(text: string): string {
  const digits = digitsOf(text)
  return /^(?:[0-9]{9}[0-9X]|97[89][0-9]{10})$/.test(digits) ? isbn13(digits) : ''
}

function wikipedia(text: string): string {
  const plain = text.normalize('NFC')
  const colon = plain.indexOf(':')
  const language = colon < 0 ? plain : plain.slice(0, colon)
  const title = colon < 0 ? '' : plain.slice(colon + 1).replace(/[_ \u00a0]+/g, '_').replace(/^_|_$/g, '')
  const [first = ''] = title
  // A capital letter can join the mark after it.
  return `${lower(language)}:${capital(first, lower(language))}${title.slice(first.length)}`.normalize('NFC')
}

/** The first letter of a title as Wikipedia writes it: one letter stays one, and Georgian has no capitals. */
function capital(letter: string, language: string): string {
  if (letter === 'i' && (language === 'az' || language === 'tr')) return '\u0130' // i18n-exempt: a letter, not a word
  const upper = letter.toUpperCase()
  return [...upper].length !== 1 || /[\u10d0-\u10ff]/.test(letter) ? letter : upper
}

/** The Library of Congress prints `n 79-21164` for `n79021164`. */
function loc(text: string): string {
  const plain = lower(text.replace(/[ \u00a0]/g, ''))
  const parts = /^([a-z]+)([0-9]{2}|[0-9]{4})-([0-9]{1,6})$/.exec(plain)
  return parts ? `${parts[1]}${parts[2]}${parts[3]!.padStart(6, '0')}` : plain
}

/** Without the version and the subject class: arXiv answers `math.GT/0309136` with `math/0309136`. */
const arxiv = (text: string) =>
  lower(text.replace(/ ?\[[A-Za-z.-]+\]$/, '').replace(/v[0-9]+$/i, '')).replace(/\.[a-z]{2}\//, '/')

const SPELLINGS: Partial<Record<SchemeKey, (text: string) => string>> = {
  doi: text => text.toLowerCase(),
  isbn,
  arxiv,
  wikipedia,
  loc,
  orcid: text => digitsOf(text).replace(/(.{4})(?=.)/gu, '$1-'),
  isni: digitsOf,
  wikidata: upper,
  openalex: upper,
  sep: lower,
  iep: lower,
  philpeople: lower,
}

/** ISO 7064 MOD 11-2: finds each wrong digit and each swap of two neighbours. */
function mod112(digits: string): boolean {
  const total = [...digits.slice(0, -1)].reduce((sum, digit) => (sum + Number(digit)) * 2 % 11, 0)
  return '0123456789X'[(12 - total) % 11] === digits.at(-1)
}

function numberOf(scheme: Scheme, text: string): string | null {
  const number = SPELLINGS[scheme.key]?.(text) ?? text
  if (!whole(scheme.pattern, number)) return null
  if (scheme.check === 'mod11-2' && !mod112(number.replaceAll('-', ''))) return null
  return pageOf(scheme, number).length <= MAX_CHARS ? number : null
}

function pageOf(scheme: Scheme, number: string): string {
  const found = whole(scheme.pattern, number)!
  return filled(scheme.address, name => encodeURIComponent(found[Number(name)] ?? '').replace(SEPARATOR, '/').replaceAll('%3A', ':'))
}

const filled = (template: string, value: (name: string) => string | undefined) =>
  template.replace(/\{(\w+)\}/g, (_, name: string) => value(name) ?? '')

/** The service of an address and the number in it, which can be none of the service's. */
function inAddress(text: string): { scheme: Scheme; number: string } | null {
  const parts = ADDRESS.exec(text)
  const path = parts && !STEP.test(parts[2]!) ? decoded(parts[2]!) : ''
  if (!parts || !path) return null
  const place = `${lower(parts[1]!)}/${path}`
  for (const scheme of schemes) {
    for (const address of scheme.addresses) {
      const found = whole(address.at, place)
      if (!found) continue
      const query = address.query ? field(parts[3] ?? '', address.query) : ''
      return { scheme, number: filled(address.id, name => (name === 'query' ? query : found[Number(name)])) }
    }
  }
  return null
}

/** What stands after a label of `scheme`; '' without one. */
function labelled(scheme: Scheme, text: string): string {
  for (const label of scheme.labels) {
    const end = lower(text).startsWith(label) && /^(?:[ \u00a0]*:[ \u00a0]*|[ \u00a0]+)/.exec(text.slice(label.length))
    if (end) return text.slice(label.length + end[0].length)
  }
  return ''
}

function webAddress(text: string): string | null {
  const parts = WEB.exec(text)
  if (!parts) return null
  const scheme = lower(parts[1]!)
  const host = lower(parts[2]!)
  if (NUMERIC.test(host) && !IPV4.test(host)) return null
  if (Number((parts[3] ?? '').slice(1)) > 65535) return null
  const port = parts[3] === (scheme === 'http' ? ':80' : ':443') ? '' : parts[3] ?? ''
  const rest = parts[4] ?? ''
  return `${scheme}://${host}${port}${rest.startsWith('/') ? rest : `/${rest}`}`
}

/** The service and the number that `text` names as an address, with a label or alone. */
export function recognize(text: string): ServiceNumber | null {
  const plain = clean(text)
  if (!plain) return null
  const linked = inAddress(plain)
  if (linked) {
    const number = numberOf(linked.scheme, linked.number)
    return number ? { service: linked.scheme.key, number } : null
  }
  for (const scheme of schemes) {
    const rest = labelled(scheme, plain)
    const number = rest && numberOf(scheme, rest)
    if (number) return { service: scheme.key, number }
  }
  for (const scheme of schemes) {
    const number = scheme.bare && numberOf(scheme, plain)
    if (number && whole(scheme.bare, number)) return { service: scheme.key, number }
  }
  return null
}

/** The one spelling of a number, or of an address, of `service`; null when it is not well formed. */
export function normalize(service: ServiceKey, number: string): string | null {
  const plain = clean(number)
  if (!plain) return null
  if (service === 'web') return webAddress(plain)
  const scheme = schemes.find(({ key }) => key === service)!
  const linked = inAddress(plain)
  if (linked) return linked.scheme === scheme ? numberOf(scheme, linked.number) : null
  return numberOf(scheme, labelled(scheme, plain) || plain)
}

/** The page of a number at `service`; null when the number is not well formed. */
export function address(service: ServiceKey, number: string): string | null {
  const spelled = normalize(service, number)
  if (spelled === null || service === 'web') return spelled
  return pageOf(schemes.find(({ key }) => key === service)!, spelled)
}
