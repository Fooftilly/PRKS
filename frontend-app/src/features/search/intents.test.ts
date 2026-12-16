import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserSearchIntents, type SearchIntentOwner } from './intents'

afterEach(() => {
  delete window.prksNavigate
  delete window.prksOpenSavedViewModalFromCurrentSearch
})

function owner(current: { generation: number }, routeName = 'search'): SearchIntentOwner {
  return {
    tabId: 'tab-main',
    isCurrent: (generation) => generation === current.generation,
    lastResolvedRoute: { name: routeName },
  }
}

describe('search intents', () => {
  it('navigates the owning tab through the canonical query codec', () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const state = { generation: 2 }
    const intents = browserSearchIntents(owner(state), 2, '#/search?q=a')
    expect(intents.run({ any: false, q: ' a ', author: ' b ', publisher: '' })).toBe(true)
    expect(navigate).toHaveBeenLastCalledWith('#/search?q=a&author=b', { tabId: 'tab-main' })
    expect(intents.run({ any: true, q: 'all', author: 'ignored', publisher: 'ignored' })).toBe(true)
    expect(navigate).toHaveBeenLastCalledWith('#/search?any=1&q=all', { tabId: 'tab-main' })
  })

  it('clears applied criteria only on the owning search tab', () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const state = { generation: 2 }
    const intents = browserSearchIntents(owner(state), 2, '#/search?author=b')
    intents.clear()
    expect(navigate).toHaveBeenCalledWith('#/search', { tabId: 'tab-main' })
    state.generation++
    intents.clear()
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('removes one criterion only on the owning search tab', () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const state = { generation: 2 }
    const intents = browserSearchIntents(owner(state), 2, '#/search?any=1&q=a&author=b')
    const applied = { any: true, q: 'a', tag: '', author: 'b', publisher: '' }
    intents.removeCriterion(applied, 'q')
    expect(navigate).toHaveBeenLastCalledWith('#/search?author=b', { tabId: 'tab-main' })
    intents.removeCriterion({ ...applied, q: '' }, 'author')
    expect(navigate).toHaveBeenLastCalledWith('#/search', { tabId: 'tab-main' })
    state.generation++
    intents.removeCriterion(applied, 'author')
    expect(navigate).toHaveBeenCalledTimes(2)
  })

  it('does not navigate an empty form', () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const intents = browserSearchIntents(owner({ generation: 1 }), 1, '#/search')
    expect(intents.run({ any: true, q: '  ', author: 'a', publisher: '' })).toBe(false)
    expect(intents.run({ any: false, q: '', author: ' ', publisher: '' })).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('is a no-op once the owner moved to another generation or route', () => {
    const navigate = vi.fn()
    const save = vi.fn()
    window.prksNavigate = navigate
    window.prksOpenSavedViewModalFromCurrentSearch = save
    const state = { generation: 4 }
    const stale = browserSearchIntents(owner(state), 3, '#/search?q=old')
    expect(stale.run({ any: false, q: 'x', author: '', publisher: '' })).toBe(false)
    stale.saveView()
    const elsewhere = browserSearchIntents(owner(state, 'recent'), 4, '#/search?q=old')
    expect(elsewhere.run({ any: false, q: 'x', author: '', publisher: '' })).toBe(false)
    elsewhere.saveView()
    expect(navigate).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it('opens Save View with the owner canonical hash, not location.hash', () => {
    const save = vi.fn()
    window.prksOpenSavedViewModalFromCurrentSearch = save
    window.location.hash = '#/folders'
    browserSearchIntents(owner({ generation: 1 }), 1, '#/search?q=mine').saveView()
    expect(save).toHaveBeenCalledWith('#/search?q=mine')
  })
})
