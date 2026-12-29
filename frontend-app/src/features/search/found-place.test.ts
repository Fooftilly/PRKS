import { expect, it } from 'vitest'
import { foundPlace, textsToFind } from './found-place'
import type { SearchResultRow } from './types'

const row = (...fields: string[]) => ({ id: 'W-1', matches: fields.map((field) => ({ field, text: null, alias: null })) }) as unknown as SearchResultRow

it('looks for all words together first, then for the longest word', () => {
  expect(textsToFind('  tidal   marsh ')).toEqual(['tidal marsh', 'tidal', 'marsh'])
  expect(textsToFind('marsh')).toEqual(['marsh'])
  expect(textsToFind('tidal-marsh')).toEqual(['tidal-marsh', 'tidal', 'marsh'])
  expect(textsToFind('salt_marsh flora')).toEqual(['salt_marsh flora', 'marsh', 'flora', 'salt'])
  expect(textsToFind('a sedimentation')).toEqual(['a sedimentation', 'sedimentation', 'a'])
})

it('looks for a phrase first', () => {
  expect(textsToFind('delta "tidal marsh"')).toEqual(['tidal marsh', 'delta', 'tidal', 'marsh'])
  expect(textsToFind('„plima i oseka”')[0]).toBe('plima i oseka')
  expect(textsToFind('" - "')).toEqual([])
})

it('names the PDF or the notes, and no place for a match in another field', () => {
  expect(JSON.parse(foundPlace(row('tag', 'pdf'), 'marsh')!)).toEqual({ workId: 'W-1', field: 'pdf', texts: ['marsh'] })
  expect(JSON.parse(foundPlace(row('notes'), 'marsh')!)).toMatchObject({ field: 'notes' })
  expect(foundPlace(row('journal'), 'marsh')).toBeUndefined()
  expect(foundPlace({ id: 'W-1' } as SearchResultRow, 'marsh')).toBeUndefined()
})
