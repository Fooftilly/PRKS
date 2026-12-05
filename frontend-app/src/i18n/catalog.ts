import type { CatalogTree } from './pseudo'

/** Every catalog file, `./locales/<locale>/<surface>.json`, bundled at build time. */
const files = import.meta.glob<CatalogTree>('./locales/*/*.json', { eager: true, import: 'default' })

/** Catalog trees by locale code; each tree's top-level keys are its surface file names. */
export function bundledCatalogs(): Record<string, CatalogTree> {
  const out: Record<string, CatalogTree> = {}
  for (const [path, tree] of Object.entries(files)) {
    const match = /\.\/locales\/([^/]+)\/([^/]+)\.json$/.exec(path)
    if (!match) continue
    const [, locale, surface] = match as unknown as [string, string, string]
    out[locale] ??= {}
    out[locale][surface] = tree
  }
  return out
}
