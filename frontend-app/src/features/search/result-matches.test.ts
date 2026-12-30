import '../../../../frontend/js/research-links.js'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { h } from 'vue'
import { matchParts, searchMatches } from './result-matches'
import SearchMatches from './SearchMatches.vue'
import SearchResultsCollection from './SearchResultsCollection.vue'
import { buildSearchResultsProjection } from './projection'

const hits = (text: string, query: string) => matchParts(text, query).filter((part) => part.hit).map((part) => part.text)
const match = (field: string, text: string | null = null, alias: string | null = null) => ({ field, text, alias })

describe('the words of a search in a field', () => {
  it.each([
    ['The Philosophical Review', 'philosophical review', ['Philosophical Review']],
    ['The Philosophical Review', '“review” the', ['The', 'Review']],
    ['Đurić, Časopis', 'djuric casopis', ['Đurić, Časopis']],
    ['10.1007/s11098-020', '10.1007/s11098', ['10.1007/s11098']],
    ['Mind', '"—" ', []],
  ])('%s: %s', (text, query, expected) => {
    expect(hits(text, query)).toEqual(expected)
    expect(matchParts(text, query).map((part) => part.text).join('')).toBe(text)
  })
})

describe('where the search found a file', () => {
  it('marks a word that the search has with signs', () => {
    expect(hits('Learn C++', 'C++')).toEqual(['C'])
  })

  it('marks a whole ISBN that was typed without its hyphens', () => {
    const isbn = '978-0-19-511789-9'
    expect(searchMatches({ matches: [match('isbn', isbn)] }, '9780195117899')[0]!.parts).toEqual([{ text: isbn, hit: true }])
  })

  it('names each field, the alias of a tag, and a long text without its text', () => {
    const facts = searchMatches({ matches: [
      match('journal', 'Mind'), match('tag', 'consciousness', 'awareness'), match('abstract'), match('pdf'), match('later'),
    ] }, 'mind awareness')
    const line = mount(() => h('p', h(SearchMatches, { matches: facts })))
    expect(line.text().replace(/\s+/g, ' ')).toBe(
      'Journal: Mind · Tag: consciousness (also awareness) · In the abstract · In the text of the PDF')
    expect(line.findAll('mark').map((mark) => mark.text())).toEqual(['Mind', 'awareness'])
  })

  it('takes the place of the abstract on the card and describes its link', () => {
    const rows = [
      { id: 'W-1', title: 'Bat', abstract: 'Long text', matches: [match('journal', 'Mind')] },
      { id: 'W-2', title: 'Mind', abstract: 'Other text', matches: [] },
    ]
    const list = mount(SearchResultsCollection, {
      props: { projection: buildSearchResultsProjection({ rows, generation: 1 }), words: 'mind', sortList: 'search' },
      attachTo: document.body,
    })
    const contexts = list.findAll('.work-card__context')
    expect(contexts.map((context) => context.text().replace(/\s+/g, ' '))).toEqual(['Journal: Mind', 'Other text…'])
    expect(list.find('.work-card__link').attributes('aria-describedby')).toContain(contexts[0].attributes('id'))
    list.unmount()
  })
})
