import '../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { filterConceptIndexItems } from '../features/concepts/match'
import { filterPositionIndexItems } from '../features/positions/match'
import { filterArgumentIndexItems } from '../features/arguments/match'

describe('research directory ordering', () => {
  it('groups normalized exact, prefix and interior titles above description hits without changing the list', () => {
    const items = ['Wind', 'Sand dune', 'Dune grass', 'DUNE', 'Beach', 'Dune crest', 'Dunes'].map(
      (name, index) => ({ id: String(index), name, description: 'dune' }),
    )
    const names = (query: string) => filterPositionIndexItems(items, query).map(row => row.name)
    expect(names(' Dune ')).toEqual(['DUNE', 'Dune grass', 'Dune crest', 'Dunes', 'Sand dune', 'Wind', 'Beach'])
    expect(names('  ')).toEqual(['Wind', 'Sand dune', 'Dune grass', 'DUNE', 'Beach', 'Dune crest', 'Dunes'])
  })

  it('keeps both aliases and parents behind a title hit', () => {
    const base = { aliases: [], parents: [], mention_count: 0, subconcept_count: 0 }
    const alias = { ...base, id: '1', name: 'Beach', aliases: ['Dune'] }
    const child = { ...base, id: '2', name: 'Crest', parents: [{ id: '3', name: 'Dune' }] }
    const title = { ...base, id: '3', name: 'Dune' }
    expect(filterConceptIndexItems([alias, child, title], 'dune')).toEqual([title, alias, child])
  })

  it('keeps body hits and equally named Arguments and Stances in their original groups', () => {
    const base = { targets: [], sources: [], kind: 'argument' as const, response_count: 0, main_text: '' }
    const body = { ...base, id: '1', name: 'Beach', main_text: 'Dune' }
    const stance = { ...base, id: '2', name: 'Dune', kind: 'stance' as const }
    const argument = { ...base, id: '3', name: 'Dune' }
    expect(filterArgumentIndexItems([body, stance, argument], 'dune')).toEqual([stance, argument, body])
  })
})
