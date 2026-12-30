import { readIdentifier, type Identifier } from '../../domain/identifiers'

export type TypedSource =
  | { readonly kind: 'identifier'; readonly identifier: Identifier }
  | { readonly kind: 'youtube'; readonly url: string }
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
export function readTypedSource(text: string, youtubeId: (url: string) => string): TypedSource | null {
  const typed = text.trim()
  if (!typed) return null
  const identifier = readIdentifier(typed)
  if (identifier) return { kind: 'identifier', identifier }
  const url = /\s/.test(typed) ? null : address(typed)
  if (!url) return null
  return youtubeId(url.href) ? { kind: 'youtube', url: url.href } : { kind: 'address', url: url.href, host: url.hostname.replace(/^www\./, '') }
}
