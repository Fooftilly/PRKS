/**
 * The outside sources: which addresses name an item, and
 * its page and player. The rules come from the server's adapters through
 * `scripts/write_sources.py`, so both sides read an address alike, and this
 * side also without a connection. `tests/fixtures/sources.json` checks both.
 */
import { SOURCES } from './generated/sources'
import { readIdentifier } from './identifiers'

export interface SourceRules {
  readonly id: string
  readonly name: string
  /** Such as `the Internet Archive`. */
  readonly nameInText: string
  readonly hosts: readonly string[]
  readonly addresses: readonly { readonly path: string; readonly id: string; readonly query: string }[]
  /** Forms without an address, such as `arXiv:2301.00001`. */
  readonly written: readonly { readonly path: string; readonly id: string }[]
  readonly pattern: string
  readonly page: string
  /** The pages of identifiers that have another form. */
  readonly otherPages: readonly { readonly pattern: string; readonly page: string }[]
  readonly saving: 'automatic' | 'by_hand' | 'none'
  readonly hasParts: boolean
  /** An item can be a book, so it keeps a document type of its own. */
  readonly keepsDocType: boolean
  readonly player: { readonly address: string; readonly whole: string; readonly autoplay: string; readonly start: string } | null
}

export interface SourceAddress {
  readonly source: SourceRules
  readonly id: string
}

/** The bound of every identifier. */
export const MAX_SOURCE_ID_CHARS = 512

/** One part of a path in the one spelling both parsers use, or ''. */
function spelled(part: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(part)).replace(/[!'()*]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`)
  } catch {
    return ''
  }
}

export const isSourceId = (source: SourceRules, id: string): boolean =>
  id.length <= MAX_SOURCE_ID_CHARS && new RegExp(`^(?:${source.pattern})$`).test(id)

export const sourceOf = (id: unknown): SourceRules | undefined => SOURCES.find((source) => source.id === id)

function named(source: SourceRules, rule: { path: string; id: string }, text: string, query = ''): SourceAddress | null | undefined {
  const match = new RegExp(`^(?:${rule.path})$`).exec(text)
  if (!match) return undefined
  const id = rule.id.replace(/\{(\w+)\}/g, (_, name: string) => (name === 'query' ? query : match[Number(name)] ?? ''))
  return isSourceId(source, id) ? { source, id } : null
}

/** The item that somebody names without an address, or null. */
export function readWrittenSource(text: string): SourceAddress | null {
  const identifier = readIdentifier(text)
  const written = identifier?.kind === 'doi' ? identifier.value : text.trim()
  for (const source of SOURCES) {
    for (const rule of source.written) {
      const found = named(source, rule, written)
      if (found) return found
    }
  }
  return null
}

/** The item an http(s) address names, or null. Hosts are compared whole. */
export function readSource(address: unknown): SourceAddress | null {
  let url: URL
  try {
    url = new URL(String(address ?? '').trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const source = SOURCES.find(({ hosts }) => hosts.includes(url.hostname))
  if (!source) return null
  const fields = new URLSearchParams(url.search.replaceAll(';', '&'))
  const path = url.pathname.split('/').filter(Boolean).map(spelled).join('/')
  for (const rule of source.addresses) {
    const found = named(source, rule, path, rule.query ? (fields.get(rule.query) ?? '').trim() : '')
    if (found !== undefined) return found
  }
  return null
}

/** The item an identifier is a part of, or the identifier itself. */
export const itemOf = ({ source, id }: SourceAddress): string => (source.hasParts ? id.split('/', 1)[0]! : id)

export const sourcePage = (source: SourceRules, id: string): string =>
  (source.otherPages.find(({ pattern }) => new RegExp(`^(?:${pattern})$`).test(id)) ?? source).page.replace('{id}', () => id)

/** The host people know a source by, or that of one of its pages. */
export const sourceHost = (source: SourceRules, page = ''): string => new URL(page || source.page).host.replace(/^www\./, '')

/** The address of the player, for an iframe. `start`: whole seconds, 0 for the start. */
export function sourcePlayer({ source, id }: SourceAddress, autoplay: boolean, start: number): string {
  const player = source.player!
  const said = [itemOf({ source, id }) === id && player.whole, autoplay && player.autoplay, start && player.start.replace('{seconds}', String(start))].filter(Boolean)
  return player.address.replace('{id}', () => id) + (said.length ? `?${said.join('&')}` : '')
}
