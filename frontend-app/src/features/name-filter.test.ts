import '../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { nameDistance, similarNames } from './name-filter'

describe('nameDistance', () => {
  it.each([
    ['Ana Čolić', 'ana čolić', 0],
    ['Ana Čolić', 'Čolić, Ana', 0],
    ['Jean-Paul Sartre', 'Sartre Jean Paul', 0],
    ['Ana Čolić', 'Colic Ana', 1],
    ['Slavko Đurić', 'Slavko Duric', 1],
    ['Botanical illustration', 'Botancial illustration', 2],
    ['Botanical illustration', 'Botanicl ilustration', 3],
  ])('puts %s and %s %i apart', (name, typed, distance) => {
    expect(nameDistance(name, typed)).toBe(distance)
  })

  it.each([
    ['Art', 'Ark'],
    ['Kos', 'Kit'],
    ['Volume 12', 'Volume 13'],
    ['Volume 1.2', 'Volume 12'],
    ['Volume 1 part 2', 'Volume 2 part 1'],
    ['Philosophy', 'Physiology'],
    ['Ana Čolić', 'Ana Marković'],
    ['Ana Čolić', ''],
  ])('takes %s and %s for different names', (name, typed) => {
    expect(nameDistance(name, typed)).toBe(Infinity)
  })
})

describe('similarNames', () => {
  it('lists the nearest names first and reads every alias', () => {
    const rows = [
      { id: 'two', names: ['Estetka'] },
      { id: 'one', names: ['Art', 'Estétika'] },
      { id: 'none', names: ['Etika'] },
    ]
    expect(similarNames(rows, 'Estetika', row => row.names).map(row => row.id)).toEqual(['one', 'two'])
    expect(similarNames(rows, '  ', row => row.names)).toEqual([])
  })
})
