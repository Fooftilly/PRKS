import { afterEach, describe, expect, it } from 'vitest'
import { loadPickerCatalogs, projectPickerItems } from './picker'

describe('projectPickerItems', () => {
  it('lists every record type and leaves the asking question out', () => {
    const items = projectPickerItems(
      {
        works: [{ id: 'W-1', title: 'Minima Moralia' }, { title: 'no id' }],
        persons: [{ id: 'P-1', first_name: 'Theodor', last_name: 'Adorno', aliases: 'Wiesengrund' }],
        concepts: [{ id: 'C-1', name: 'Late style', aliases: ['Spätstil'] }],
        positions: [{ id: 'PO-1', name: 'Formalism' }],
        arguments: [{ id: 'A-1', name: 'From the sketches' }],
        notes: [{ id: 'N-1', title: 'Chapter plan' }],
      },
      {
        questions: [
          { id: 'RQ-1', statement: 'Asking' } as never,
          { id: 'RQ-2', statement: 'Other' } as never,
        ],
      },
      'RQ-1',
    )
    expect(items.map((item) => [item.pickType, item.id, item.label])).toEqual([
      ['work', 'W-1', 'Minima Moralia'],
      ['person', 'P-1', 'Theodor Adorno'],
      ['concept', 'C-1', 'Late style'],
      ['position', 'PO-1', 'Formalism'],
      ['argument', 'A-1', 'From the sketches'],
      ['note', 'N-1', 'Chapter plan'],
      ['question', 'RQ-2', 'Other'],
    ])
    expect(items[1].haystack).toContain('Wiesengrund')
    expect(items[2].haystack).toContain('Spätstil')
  })

  it('treats a missing catalog as empty', () => {
    expect(projectPickerItems({ works: null, persons: undefined, concepts: {}, positions: [], arguments: [], notes: null }, { questions: [] }, null)).toEqual([])
  })
})

describe('loadPickerCatalogs', () => {
  type Reads = Record<string, unknown>
  const w = window as unknown as Reads
  const NAMES = ['fetchWorks', 'fetchPersons', 'prksOfflineWorksBrowseFetch', 'prksOfflinePeopleFetch']
  afterEach(() => {
    for (const name of NAMES) delete w[name]
  })

  it('lists the Works and People this device holds when the server cannot be reached', async () => {
    // The plain readers answer an empty list for a failed request.
    w.fetchWorks = async () => []
    w.fetchPersons = async () => []
    w.prksOfflineWorksBrowseFetch = async () => ({ value: [{ id: 'W-1', title: 'Cached' }], source: 'cache' })
    w.prksOfflinePeopleFetch = async () => ({ value: [{ id: 'P-1', first_name: 'Created', last_name: 'Here' }] })

    const catalogs = await loadPickerCatalogs()

    expect(catalogs.works).toEqual([{ id: 'W-1', title: 'Cached' }])
    expect(catalogs.persons).toEqual([{ id: 'P-1', first_name: 'Created', last_name: 'Here' }])
  })

  it('lists nothing for a catalog this device cannot read', async () => {
    w.prksOfflineWorksBrowseFetch = async () => ({ value: null, source: 'unavailable' })
    w.prksOfflinePeopleFetch = async () => {
      throw new Error('offline')
    }

    const catalogs = await loadPickerCatalogs()

    expect(projectPickerItems(catalogs, { questions: [] }, null)).toEqual([])
  })
})
