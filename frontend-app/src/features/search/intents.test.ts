import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrksApiError } from '../../api/http'
import { savedViewRecords } from '../saved-views/records'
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
    expect(intents.run({ any: false, q: ' a ', author: ' b ', publisher: '', copy_kind: '' as const, copy_place: '' })).toBe(true)
    expect(navigate).toHaveBeenLastCalledWith('#/search?q=a&author=b', { tabId: 'tab-main' })
    expect(intents.run({ any: true, q: 'all', author: 'ignored', publisher: 'ignored', copy_kind: '' as const, copy_place: '' })).toBe(true)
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
    const applied = { any: true, q: 'a', tag: '', author: 'b', publisher: '', copy_kind: '' as const, copy_place: '' }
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
    expect(intents.run({ any: true, q: '  ', author: 'a', publisher: '', copy_kind: '' as const, copy_place: '' })).toBe(false)
    expect(intents.run({ any: false, q: '', author: ' ', publisher: '', copy_kind: '' as const, copy_place: '' })).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('is a no-op once the owner moved to another generation or route', () => {
    const navigate = vi.fn()
    const save = vi.fn()
    window.prksNavigate = navigate
    window.prksOpenSavedViewModalFromCurrentSearch = save
    const state = { generation: 4 }
    const stale = browserSearchIntents(owner(state), 3, '#/search?q=old')
    expect(stale.run({ any: false, q: 'x', author: '', publisher: '', copy_kind: '' as const, copy_place: '' })).toBe(false)
    stale.saveView()
    const elsewhere = browserSearchIntents(owner(state, 'recent'), 4, '#/search?q=old')
    expect(elsewhere.run({ any: false, q: 'x', author: '', publisher: '', copy_kind: '' as const, copy_place: '' })).toBe(false)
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

  it('keeps the Saved View that the search refines through every change of the criteria', () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const intents = browserSearchIntents(owner({ generation: 1 }), 1, '#/search?q=a&view=SV+1&rev=3', { id: 'SV 1', revision: 3 })
    const applied = { any: false, q: 'a', tag: '', author: 'b', publisher: '', copy_kind: '' as const, copy_place: '' }
    intents.run({ any: false, q: 'a', author: '', publisher: 'c', copy_kind: '' as const, copy_place: '' })
    intents.removeCriterion(applied, 'author')
    intents.clear()
    expect(navigate.mock.calls.map(([hash]) => hash)).toEqual([
      '#/search?q=a&publisher=c&view=SV+1&rev=3', '#/search?q=a&view=SV+1&rev=3', '#/search?view=SV+1&rev=3',
    ])
  })
})

describe('updating the Saved View of a search', () => {
  const view = {
    id: 'SV 1', name: 'Theory', search: { mode: 'advanced' as const, q: 'a', tag: '', author: '', publisher: '', copy_kind: '' as const, copy_place: '' },
    revision: 3, created_at: '', updated_at: '',
  }
  const applied = { any: false, q: 'a', tag: '', author: 'b', publisher: '', copy_kind: '' as const, copy_place: '' }
  const conflict = new PrksApiError('Changed.', 409, 'revision_conflict')

  function setup(state = { generation: 1 }) {
    const records = { ...savedViewRecords(), update: vi.fn(), get: vi.fn() }
    const navigate = vi.fn()
    window.prksNavigate = navigate
    return { records, navigate, state, intents: browserSearchIntents(owner(state), 1, '#/search', view, records) }
  }

  it('saves the criteria under the name and revision that were read, then shows the view', async () => {
    const { records, navigate, intents } = setup()
    expect(await intents.updateView(view, applied)).toEqual({ status: 'updated' })
    expect(records.update).toHaveBeenCalledWith(
      'SV 1', { name: 'Theory', search: { ...view.search, author: 'b' } }, 3,
    )
    expect(navigate).toHaveBeenCalledWith('#/views/SV%201', { tabId: 'tab-main' })
  })

  it('returns the current view when another tab changed it, unless it already runs this search', async () => {
    const { records, navigate, intents } = setup()
    const current = { ...view, name: 'Renamed', revision: 4 }
    records.update.mockRejectedValue(conflict)
    records.get.mockResolvedValueOnce(current)
    expect(await intents.updateView(view, applied)).toEqual({ status: 'conflict', current })
    expect(navigate).not.toHaveBeenCalled()
    records.get.mockResolvedValueOnce({ ...current, search: { ...view.search, author: 'b' } })
    expect(await intents.updateView(view, applied)).toEqual({ status: 'updated' })
  })

  it('reports a refusal, and nothing to a search that was left meanwhile', async () => {
    const { records, navigate, state, intents } = setup()
    records.update.mockRejectedValue(new Error('lost'))
    const refused = await intents.updateView(view, applied)
    expect(refused.status === 'error' && refused.message()).toBe('Could not update Saved View.')
    records.update.mockImplementation(async () => { state.generation += 1 })
    expect(await intents.updateView(view, applied)).toEqual({ status: 'quiet' })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('tells a deleted view from a refusal, also when the deletion follows a conflict', async () => {
    const { records, intents } = setup()
    records.update.mockRejectedValueOnce(new PrksApiError('Not found.', 404)).mockRejectedValueOnce(conflict)
    records.get.mockResolvedValueOnce(null)
    expect(await intents.updateView(view, applied)).toEqual({ status: 'deleted' })
    expect(await intents.updateView(view, applied)).toEqual({ status: 'deleted' })
  })
})
