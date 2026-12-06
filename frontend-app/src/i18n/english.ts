import type { SourceTree } from './source'

const files = import.meta.glob<SourceTree>('./locales/en/*.json', { eager: true, import: 'default' })

/** Every English catalog this bundle carries, by surface. */
export function englishMessages(): SourceTree {
  const tree: Record<string, SourceTree> = {}
  for (const [path, catalog] of Object.entries(files)) {
    const surface = /\/([^/]+)\.json$/.exec(path)?.[1]
    if (surface) tree[surface] = catalog
  }
  return tree
}
