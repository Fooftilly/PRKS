import { expect, it } from 'vitest'
import { foundPlace, textsToFind } from './found-place'
import type { SearchResultRow } from './types'

const typed = (query: string) => textsToFind(query).filter((text) => !/[а-џ]/u.test(text))

const row = (...fields: string[]) => ({ id: 'W-1', matches: fields.map((field) => ({ field, text: null, alias: null })) }) as unknown as SearchResultRow

it('looks for all words together first, then for the longest word', () => {
  expect(typed('  tidal   marsh ')).toEqual(['tidal marsh', 'tidal', 'marsh'])
  expect(typed('marsh')).toEqual(['marsh'])
  expect(typed('tidal-marsh')).toEqual(['tidal-marsh', 'tidal', 'marsh'])
  expect(typed('salt_marsh flora')).toEqual(['salt_marsh flora', 'marsh', 'flora', 'salt'])
  expect(typed('a sedimentation')).toEqual(['a sedimentation', 'sedimentation', 'a'])
})

it('looks for a phrase first', () => {
  expect(typed('delta "tidal marsh"')).toEqual(['tidal marsh', 'delta', 'tidal', 'marsh'])
  expect(typed('„plima i oseka”')[0]).toBe('plima i oseka')
  expect(typed('" - "')).toEqual([])
})

it('keeps every word, because the shortest can be the only one that the field holds', () => {
  const words = 'sedimentation restoration vegetation estuaries wetlands coastal salinity ecology mud'
  expect(typed(words)).toHaveLength(10)
  expect(typed(words).at(-1)).toBe('mud')
})

it('looks for the spellings that the search finds as well', () => {
  expect(textsToFind('Djordje')).toEqual(['Djordje', 'đorđe', 'ђорђе'])
  expect(textsToFind('Ђорђе')).toEqual(['Ђорђе', 'đorđe', 'djordje', 'ђорђе'])
  expect(textsToFind('Đorđe')).toEqual(['Đorđe', 'djordje', 'ђорђе'])
  expect(textsToFind('Љубљана')).toContain('ljubljana')
  expect(textsToFind('Ljubljana').at(-1)).toBe('љубљана')
  expect(textsToFind('wetland')).toEqual(['wetland'])
  expect(typed('marsh,')).toEqual(['marsh,', 'marsh'])
  expect(typed("l'homme (tidal)")).toEqual(["l'homme (tidal)", "l'homme", '(tidal)', 'homme', 'tidal'])
})

it('names the PDF or the notes, and no place for a match in another field', () => {
  expect(JSON.parse(foundPlace(row('tag', 'pdf'), 'marsh')!)).toEqual({ ownerId: 'W-1', field: 'pdf', texts: ['marsh', 'марсх'] })
  expect(JSON.parse(foundPlace(row('notes'), 'marsh')!)).toMatchObject({ field: 'notes' })
  expect(JSON.parse(foundPlace(row('transcript'), 'marsh')!)).toMatchObject({ field: 'transcript' })
  expect(JSON.parse(foundPlace(row('transcription'), 'marsh')!)).toMatchObject({ field: 'transcription' })
  expect(JSON.parse(foundPlace({ id: 'W-1', matches: [{ field: 'place', text: 'Marsh', alias: null, region_id: 'RG-1' }] } as unknown as SearchResultRow, 'marsh')!)).toMatchObject({ field: 'place', region: 'RG-1' })
  expect(foundPlace(row('journal'), 'marsh')).toBeUndefined()
  expect(foundPlace({ id: 'W-1' } as SearchResultRow, 'marsh')).toBeUndefined()
})
