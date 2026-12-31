import { readIdentifier, type Identifier } from '../../domain/identifiers'
import { readSource, readWrittenSource, sourcePage, type SourceAddress } from '../../domain/sources'
import { readVideo } from '../../domain/video-sites'

export type TypedSource =
  | { readonly kind: 'identifier'; readonly identifier: Identifier }
  | { readonly kind: 'video'; readonly url: string }
  | { readonly kind: 'source'; readonly url: string; readonly item: SourceAddress }
  | { readonly kind: 'address'; readonly url: string; readonly host: string }

const WITHOUT_SCHEME = /^(?:[a-z\d-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i

function address(text: string): URL | null {
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : WITHOUT_SCHEME.test(text) ? `https://${text}` : '')
    // A link that stays in the library names no account.
    url.username = ''
    url.password = ''
    return url.hostname.includes('.') ? url : null
  } catch {
    return null
  }
}

/** What somebody typed or pasted as a source, or null for a text that names none. */
export function readTypedSource(text: string): TypedSource | null {
  const typed = text.trim()
  if (!typed) return null
  // Before the DOI: a source can have DOIs of its own.
  const written = readWrittenSource(typed)
  if (written) return { kind: 'source', url: sourcePage(written.source, written.id), item: written }
  const identifier = readIdentifier(typed)
  if (identifier) return { kind: 'identifier', identifier }
  const url = /\s/.test(typed) ? null : address(typed)
  if (!url) return null
  const item = readSource(url.href)
  if (item) return { kind: 'source', url: url.href, item }
  return readVideo(url.href) ? { kind: 'video', url: url.href } : { kind: 'address', url: url.href, host: url.hostname.replace(/^www\./, '') }
}
