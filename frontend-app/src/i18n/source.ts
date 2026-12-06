export type SourceTree = { readonly [key: string]: string | SourceTree }

type Params = Readonly<Record<string, string | number>> | undefined

const englishPlural = new Intl.PluralRules('en')
const englishNumber = (value: number): string => new Intl.NumberFormat('en').format(value)

/**
 * The English message for `key` in `tree`, with its parameters, or null when the tree lacks it.
 * Numbers go through `formatNumber`: the wording is English, the digits follow the device.
 */
export function sourceMessage(
  tree: SourceTree,
  key: string,
  params: Params,
  formatNumber: (value: number) => string = englishNumber,
): string | null {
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
    return typeof value === 'number' ? formatNumber(value) : String(value)
  })
}

type LookupRuntime = {
  t(key: string, params?: Params): string
  readonly format?: { readonly number?: (value: number) => string }
}

/**
 * Make `runtime.t` show the English message of `tree` where the runtime answers the key itself.
 * A cached older runtime lacks the keys of newer classic scripts.
 */
export function installEnglishFallback(runtime: LookupRuntime, tree: SourceTree): void {
  const own = runtime.t.bind(runtime)
  runtime.t = (key, params) => {
    const text = own(key, params)
    if (text !== key) return text
    const number = runtime.format?.number
    return sourceMessage(tree, key, params, typeof number === 'function' ? (value) => number(value) : undefined) ?? text
  }
}
