import '../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { cases } from '../../../tests/fixtures/name_distance_cases.json'
import { filterNames, indexName, keyHas, keyIs, keyStarts, nameDistance, nameFilterKey, nameHasWords, nameMatches, similarNames, textsMatch } from './name-filter'

describe('nameDistance', () => {
  it.each(cases as [string, string, number | null][])('puts %s and %s %s apart', (name, typed, distance) => {
    expect(nameDistance(name, typed)).toBe(distance ?? Infinity)
    expect(nameDistance(typed, name)).toBe(distance ?? Infinity)
  })
})

describe('the authors of a file with some linked people', () => {
  const list = (text: string, ...linked: string[]) => window.prksWholeAuthorList(text, linked)

  it('takes the others from the text, in its order', () => {
    expect(list('New, Author; Ćirković, Sima; Plato', 'Sima Cirkovic')).toEqual(['Author New', 'Sima Cirkovic', 'Plato'])
    expect(list('Davies, Alice; Davy, Alice', 'Alice Davy')).toEqual(['Alice Davies', 'Alice Davy'])
    expect(list('New, Author; Đorđević, Ana', 'Ana Djordjevic')).toEqual(['Author New', 'Ana Djordjevic'])
  })

  it.each([
    ['nobody is linked', 'Zec, Ana; Kos, Iva', []],
    ['everybody is linked', 'Zec, Ana', ['Ana Zec']],
    ['only the letters of a linked author are in the text', 'Na, Li; Kos, Iva', ['Lin A']],
    ['a linked author is not in the text', 'Zec, Ana; Kos, Iva', ['Mark Twain']],
  ])('is the linked people alone when %s', (_name, text, linked) => {
    expect(list(text, ...linked)).toBeNull()
  })

  it('leaves the channel of a video alone', () => {
    const work = { author_text: 'Zec, Ana; Kos, Iva', linked_people: [{ role_type: 'Author', display_name: 'Ana Zec' }] }
    expect(window.prksWholeAuthors!(work)).toBe('Ana Zec, Iva Kos')
    expect(window.prksWholeAuthors!({ ...work, source_kind: 'video' })).toBe('')
  })

  it('names every person interviewed until an author is linked', () => {
    const person = (role_type: string, display_name: string) => ({ role_type, display_name })
    const author_text = 'Zec, Ana; Kos, Iva'
    const linked_people = [person('Interviewer', 'Jana Novak'), person('Interviewee', 'Ana Zec')]
    expect(window.prksWholeAuthors!({ author_text, linked_people })).toBe('Ana Zec, Iva Kos')
    expect(window.prksWholeAuthors!({ author_text, linked_people: [...linked_people, person('Author', 'Mark Twain')] })).toBe('')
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
