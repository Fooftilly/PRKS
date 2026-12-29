export type SearchTab = 'files' | 'highlights'

/** The searches that show their highlights, by workspace tab: Back from a PDF returns to that list. */
const shown = new Set<string>()
const MOST = 100

const keyOf = (tabId: string, hash: string) => `${tabId}\n${hash}`

export function keptSearchTab(tabId: string, hash: string): SearchTab {
  return shown.has(keyOf(tabId, hash)) ? 'highlights' : 'files'
}

export function keepSearchTab(tabId: string, hash: string, tab: SearchTab): void {
  const key = keyOf(tabId, hash)
  shown.delete(key)
  if (tab === 'files') return
  shown.add(key)
  if (shown.size > MOST) shown.delete(shown.values().next().value!)
}
