import '../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { filterConceptIndexItems, matchedConceptAlias, matchConceptIndexItem } from './match'
import type { ConceptIndexItem } from './types'

function item(partial: Partial<ConceptIndexItem> & { id: string; name: string }): ConceptIndexItem {
  return {
    aliases: [],
    parents: [],
    subconcept_count: 0,
    mention_count: 0,
    ...partial,
  }
}

describe('Concept index search', () => {
  it('normalizes and matches name, aliases, and parents', () => {
    const row = item({
      id: 'C1',
      name: 'Justice',
      aliases: ['Fairness'],
      parents: [{ id: 'P1', name: 'Ethics' }],
    })
    expect(matchedConceptAlias(row, 'fair')).toBe('Fairness')
    expect(matchedConceptAlias(row, 'eth')).toBe('')
    expect(matchedConceptAlias({ ...row, aliases: ['Éditions'] }, 'E\u0301DITIONS')).toBe('Éditions')
    expect(matchConceptIndexItem({ ...row, name: 'ΟΔΟΣ' }, 'σ')).toBe(true)
    expect(filterConceptIndexItems([row], '  JUST ')).toEqual([row])
    expect(matchConceptIndexItem(row, 'fair')).toBe(true)
    expect(matchConceptIndexItem(row, 'eth')).toBe(true)
    expect(matchConceptIndexItem(row, 'xyz')).toBe(false)
    expect(filterConceptIndexItems([row], '\u0085\u001c')).toEqual([row])
    expect(filterConceptIndexItems([row], '\uFEFFjust')).toEqual([])
    expect(filterConceptIndexItems([row], 'fair')).toHaveLength(1)
    expect(filterConceptIndexItems([row], 'xyz')).toHaveLength(0)
  })
})
