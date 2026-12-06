import { t, type MessageKey } from './index'

type SourceTree = { readonly [key: string]: string | SourceTree }

function sourceText(tree: SourceTree, path: string): string | null {
  let node: string | SourceTree | undefined = tree
  for (const part of path.split('.')) {
    if (!node || typeof node === 'string') return null
    node = node[part]
  }
  return typeof node === 'string' ? node : null
}

/**
 * `t` for one catalog surface whose English messages this bundle also carries.
 * A cached `i18n.js` from an older build answers a newer key with the key
 * itself; the bundled English message then stands in, so the text stays readable.
 */
export function withSourceFallback(surface: string, english: SourceTree): typeof t {
  return ((key: MessageKey, params?: Readonly<Record<string, string | number>>) => {
    const text = (t as (k: MessageKey, p?: Readonly<Record<string, string | number>>) => string)(key, params)
    if (text !== key || !key.startsWith(surface + '.')) return text
    const source = sourceText(english, key.slice(surface.length + 1))
    if (source == null) return text
    return source.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) =>
      params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    )
  }) as typeof t
}
