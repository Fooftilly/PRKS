export type SourceTree = { readonly [key: string]: string | SourceTree }

type Params = Readonly<Record<string, string | number>> | undefined

const englishPlural = new Intl.PluralRules('en')
const englishNumber = new Intl.NumberFormat('en')

/** The English message for `key` in `tree`, with its parameters, or null when the tree lacks it. */
export function sourceMessage(tree: SourceTree, key: string, params: Params): string | null {
  const parts = key.split('.')
  const leaf = parts.pop() as string
  let node: string | SourceTree | undefined = tree
  for (const part of parts) {
    if (!node || typeof node === 'string') return null
    node = node[part]
  }
  if (!node || typeof node === 'string') return null
  const count = params?.count
  let text = node[leaf]
  if (typeof text !== 'string' && typeof count === 'number') text = node[`${leaf}_${englishPlural.select(count)}`] ?? node[`${leaf}_other`]
  if (typeof text !== 'string') return null
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => {
    if (!params || !Object.prototype.hasOwnProperty.call(params, name)) return match
    const value = params[name]
    return typeof value === 'number' ? englishNumber.format(value) : String(value)
  })
}
