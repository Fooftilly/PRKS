import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserFolderLibraryIntents } from './intents'

afterEach(() => {
  delete window.prksOfflineRecentlyAddedFetch
  delete window.prksResolveOfflineRecentlyAdded
})

const empty = { works: null, offlineCached: false, generation: null, pendingGeneration: null }

describe('Recently added', () => {
  it('shows the saved list offline and says when there is none', async () => {
    const intents = browserFolderLibraryIntents({ isCurrent: () => true }, 1)
    const read = vi.fn(async () => ({ source: 'cache', value: [{ id: 'W-1', title: 'Saved' }] }))
    window.prksOfflineRecentlyAddedFetch = read
    window.prksResolveOfflineRecentlyAdded = (result) => (result as { value: [] | null }).value
    const cached = await intents.loadRecentlyAdded(true, empty)
    expect(cached).toMatchObject({ offlineCached: true, unavailable: false, works: [{ id: 'W-1', title: 'Saved' }] })

    window.prksOfflineRecentlyAddedFetch = async () => ({ source: 'unavailable', value: null })
    expect(await intents.loadRecentlyAdded(true, empty)).toMatchObject({ works: null, unavailable: true })
  })
})
