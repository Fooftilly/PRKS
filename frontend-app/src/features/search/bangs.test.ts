import { describe, expect, it } from 'vitest'
import cases from '../../../../tests/fixtures/search_bangs.json'
import { bangChoices, bangHints, bangOf, completeBang, isYearSpan, namedKeys, parseBangs, textToFindIn, withoutPart, chosenKind, clauseText, withKind } from './bangs'

describe('one answer with the server', () => {
  it.each(cases.searches)('parses $written', ({ written, text, clauses }) => {
    expect(parseBangs(written)).toEqual({ text, clauses: clauses.map(([kind, value]) => ({ kind, value })) })
  })
  it('knows a year or a span', () => {
    expect(cases.years.filter(([written]) => !isYearSpan(String(written)))).toEqual([])
    expect(cases.notYears.filter(isYearSpan)).toEqual([])
  })
  it('knows the names of a status and a type', () => {
    for (const [value, keys] of cases.statuses) expect(namedKeys('status', String(value)).sort()).toEqual([...keys!].sort())
    for (const [value, keys] of cases.formats) expect(namedKeys('format', String(value)).sort()).toEqual([...keys!].sort())
    for (const [value, keys] of cases.types) expect(namedKeys('type', String(value)).sort()).toEqual([...keys!].sort())
  })
})

it('removes the text or one clause and keeps the others', () => {
  const written = 'consciousness !Author dennett !y 1991'
  expect(withoutPart(written, null)).toBe('!a dennett !y 1991')
  expect(withoutPart(written, 0)).toBe('consciousness !y 1991')
  expect(withoutPart(written, 1)).toBe('consciousness !a dennett')
  expect(withoutPart('!a nagel', 0)).toBe('')
})

it('opens the list for a "!" at the caret, outside quotation marks and words', () => {
  const kinds = (written: string, caret?: number) => bangChoices(written, caret)?.choices.map(({ kind }) => kind)
  expect(kinds('!')).toHaveLength(10)
  expect(kinds('mind !t')).toEqual(['tag', 'type'])
  expect(kinds('mind !PD')).toEqual(['pdf'])
  expect(kinds('! mind', 1)).toHaveLength(10)
  for (const written of ['Yahoo!', '!a ', '!x', '"say !"', '']) expect(kinds(written)).toBeUndefined()
  expect(kinds('!a mind', 1)).toBeUndefined()
})

it('writes the chosen bang at the caret', () => {
  expect(completeBang('mind !aut', 9, 5, bangOf('author'))).toEqual({ text: 'mind !a ', caret: 8 })
  expect(completeBang('! 1974', 1, 0, bangOf('year'))).toEqual({ text: '!y 1974', caret: 3 })
})

it('gives what the notes or the PDF were searched for', () => {
  expect(textToFindIn('gap !n "the gap" !y 1974 !a nagel', 'notes')).toBe('"the gap"')
  expect(textToFindIn('gap !a nagel', 'pdf')).toBe('gap')
  expect(textToFindIn('gap !pdf tide', 'book')).toBe('tide')
})

it('says why a bang does not limit the search', () => {
  expect(bangHints('consciousness !a dennett !y 1970-1980 !s planned !type book')).toEqual([])
  expect(bangHints('Yahoo! !! ?!')).toEqual([])
  expect(bangHints('mind !a ', true)).toEqual([])
  expect(bangHints('!x mind !y soon !s gone !type poem !type video !format film !a')).toEqual([
    'There is no limit “!x”. It is searched as text.',
    '“!a” limits nothing without words after it.',
    '“soon” is not a year or a span such as 1970-1980.',
    'No status has the name “gone”.',
    'No document type has the name “poem”.',
    '“video” is a format, not a document type. Write !format video.',
    'No format has the name “film”.',
  ])
})

it('reads and writes the one format or document type of a search', () => {
  expect([chosenKind('port', 'format'), chosenKind('port !format e-book', 'format'), chosenKind('!type thesis', 'type'),
    chosenKind('!format pdf !format video', 'format'), chosenKind('!type poem', 'type')]).toEqual(['', 'ebook', '*', '*', '*'])
  expect(withKind('port !format pdf !a novak !format video', 'format', 'sound')).toBe('port !a novak !format sound')
  expect(withKind('port !format pdf !type film', 'format', '')).toBe('port !type film')
  expect(withKind('', 'type', 'film')).toBe('!type film')
})

it('names a format and leaves other words of a clause as they are', () => {
  expect(clauseText({ kind: 'format', value: 'ebook' })).toBe('E-book')
  expect(clauseText({ kind: 'format', value: 'p' })).toBe('p')
  expect(clauseText({ kind: 'author', value: 'novak' })).toBe('novak')
})
