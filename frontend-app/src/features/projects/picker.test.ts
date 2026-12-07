import { describe, expect, it } from 'vitest'
import { projectPickerItems } from './picker'

describe('projectPickerItems', () => {
  it('lists every record type and leaves the asking question out', () => {
    const items = projectPickerItems(
      {
        works: [{ id: 'W-1', title: 'Minima Moralia' }, { title: 'no id' }],
        persons: [{ id: 'P-1', first_name: 'Theodor', last_name: 'Adorno', aliases: 'Wiesengrund' }],
        concepts: [{ id: 'C-1', name: 'Late style', aliases: ['Spätstil'] }],
        positions: [{ id: 'PO-1', name: 'Formalism' }],
        arguments: [{ id: 'A-1', name: 'From the sketches' }],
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
      ['question', 'RQ-2', 'Other'],
    ])
    expect(items[1].haystack).toContain('Wiesengrund')
    expect(items[2].haystack).toContain('Spätstil')
  })

  it('treats a missing catalog as empty', () => {
    expect(projectPickerItems({ works: null, persons: undefined, concepts: {}, positions: [], arguments: [] }, { questions: [] }, null)).toEqual([])
  })
})
