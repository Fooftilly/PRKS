import '../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { filterNames, indexName, keyHas, keyIs, keyStarts, nameDistance, nameFilterKey, nameHasWords, nameMatches, similarNames, textsMatch } from './name-filter'

describe('nameDistance', () => {
  it.each([
    ['Ana Čolić', 'ana čolić', 0],
    ['Ana Čolić', 'Čolić, Ana', 0],
    ['Jean-Paul Sartre', 'Sartre Jean Paul', 0],
    ['Ana Čolić', 'Colic Ana', 1],
    ['Slavko Đurić', 'Slavko Duric', 1],
    ['Slavko Đurić', 'Djuric Slavko', 1],
    ['Đorđe', 'Djorje', 2],
    ['Славко Ђурић', 'Slavko Đurić', 1],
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

describe('Serbian letters', () => {
  const matches = (name: string, query: string) => keyHas(nameFilterKey(name), nameFilterKey(query))

  it.each([
    ['Đorđe Đurić', 'Djordje Djur'],
    ['Đorđe Đurić', 'dorde'],
    ['Djordje Djuric', 'Đorđe Đur'],
    ['Ђорђе Ђурић', 'djordje'],
    ['Ђорђе Ђурић', 'Đorđe'],
    ['Đorđe', 'ђорђе'],
    ['Свест и језик', 'svest i jezik'],
    ['Svest', 'свест'],
    ['Љубав, њива и џеп', 'ljubav, njiva i dzep'],
  ])('%s is found with %s', (name, query) => {
    expect(matches(name, query)).toBe(true)
  })

  it('reads "dj" as "đ" only beside a "đ"', () => {
    expect(matches('Adjustment', 'adu')).toBe(false)
    expect(matches('Dorde', 'djordje')).toBe(false)
    expect(nameFilterKey('Adjustment')).toBe('adjustment')
  })

  it('knows the same and the starting name in both spellings', () => {
    const key = nameFilterKey('Đorđe')
    expect(keyIs(key, 'djordje')).toBe(true)
    expect(keyIs(key, 'dorde')).toBe(true)
    expect(keyIs(key, 'djorde')).toBe(false)
    expect(keyStarts(key, 'djor')).toBe(true)
    expect(nameHasWords('Đorđe Balašević', 'Balasevic, Djordje')).toBe(true)
  })

  it('finds an alias in the other spelling', () => {
    const rows = [{ id: 'P', aliases: ['Ђока'], ...indexName('George', ['Ђока']) }]
    expect(filterNames(rows, 'djoka').matches).toEqual([{ row: rows[0], matchedAlias: 'Ђока' }])
  })
})

describe('nameHasWords', () => {
  it('takes one letter as an initial', () => {
    expect(nameHasWords('Ada Lovelace', 'Lovelace, A.')).toBe(true)
    expect(nameHasWords('Immanuel Kant', 'E. K.')).toBe(false)
  })
})

describe('textsMatch', () => {
  it('takes each word from any text, and one letter only as an initial', () => {
    const texts = ['Notes on the Analytical Engine', 'Ada Lovelace', '1843']
    expect(textsMatch(texts, 'Lovelace, A. 1843')).toBe(true)
    expect(textsMatch(texts, 'Lovelace, V.')).toBe(false)
    expect(textsMatch(texts, 'lytical eng')).toBe(true)
  })
})

describe('nameMatches', () => {
  it.each([
    ['Svest i jezik', 'jezik svest', true],
    ['Svest i jezik', 'vest i', true],
    ['Свест и језик', 'jezik, svest', true],
    ['Svest i jezik', 'jezik misao', false],
  ])('%s with %s: %s', (name, query, found) => {
    expect(nameMatches(name, query)).toBe(found)
    expect(nameMatches(nameFilterKey(name), nameFilterKey(query))).toBe(found)
  })
})
