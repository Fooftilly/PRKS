import { describe, expect, it } from 'vitest'
import { renderNoteMarkdown } from '../../note-markdown/render'
import { citeLabel, quoteMarkup, sourcePages } from './quote'

const page = { page_index_start: 3, page_index_end: 3, page_label_start: '', page_label_end: '' }
const author = (last_name: string, more: object = {}) => ({ role_type: 'Author', first_name: 'A.', last_name, ...more })

describe('citeLabel', () => {
  it('names the author, the year and the printed page', () => {
    const work = { roles: [author('Chalmers'), { role_type: 'Editor', last_name: 'Shear' }], published_date: '1995-03-01' }
    expect(citeLabel(work, page)).toBe('Chalmers 1995, p. 4')
    expect(citeLabel(work, { ...page, page_index_end: 4, page_label_start: 'iv', page_label_end: 'v' })).toBe('Chalmers 1995, pp. iv–v')
  })

  it('names the printed page of a book, or its chapter', () => {
    const work = { roles: [author('Kos')], year: 2019 }
    expect(citeLabel(work, { ...page, page_label_start: '7', page_label_end: '7', chapter: 'Storm' })).toBe('Kos 2019, p. 7')
    expect(citeLabel(work, { ...page, chapter: 'Storm' })).toBe('Kos 2019, Storm')
    expect(citeLabel(work, { ...page, chapter: '' })).toBe('Kos 2019')
  })

  it('names two authors, and the first of more', () => {
    expect(citeLabel({ roles: [author('Clark'), author('Chalmers')], year: 1998 }, page)).toBe('Clark & Chalmers 1998, p. 4')
    expect(citeLabel({ roles: [author('A'), author('B'), author('C')] }, page)).toBe('A et al., p. 4')
  })

  it('reads the author line and then the title when the file has no linked author', () => {
    expect(citeLabel({ author_text: 'Clark, Andy; David Chalmers' }, page)).toBe('Clark & Chalmers, p. 4')
    expect(citeLabel({ author_text: 'Andy Clark and David Chalmers' }, page)).toBe('Clark & Chalmers, p. 4')
    expect(citeLabel({ author_text: 'van der Waals, Johannes Diderik' }, page)).toBe('van der Waals, p. 4')
    expect(citeLabel({ author_text: 'Plato' }, page)).toBe('Plato, p. 4')
    expect(citeLabel({ title: 'Notes on method' }, page)).toBe('Notes on method, p. 4')
    expect(citeLabel({}, page)).toBe('p. 4')
  })

  it('uses the name on the title page when it is another one', () => {
    expect(citeLabel({ roles: [author('Clemens', { credit_name: 'Mark Twain' })] }, page)).toBe('Twain, p. 4')
    expect(citeLabel({ roles: [author('Waals', { credit_name: 'van der Waals, Johannes Diderik' })] }, page)).toBe('van der Waals, p. 4')
  })
})

describe('sourcePages', () => {
  it('gives the printed pages of a book, and never the number of its part', () => {
    const passage = { ...page, chapter: 'Storm' }
    expect(sourcePages(passage)).toBe('')
    expect(sourcePages({ ...passage, page_label_start: '7', page_label_end: '7' })).toBe('7')
    expect(sourcePages({ ...passage, page_label_start: '7', page_label_end: '8' })).toBe('7–8')
    expect(sourcePages({ ...page, page_label_start: 'iv', page_label_end: 'iv' })).toBe('iv')
  })
})

describe('quoteMarkup', () => {
  it.each([
    'Compare ==x== and a === b at https://example.org/a_b?c=1&d=2.',
    'Write to ana.zec@example.org or see www.example.org and HTTP://EXAMPLE.ORG',
    '=== Title ===',
    '#1 *a* _b_ `c` ~~d~~ <b>e</b> $f$ $$g$$ [h](i) ![j](k) [^1] &amp; 3 < 4',
  ])('shows "%s" in the note as it is', (quote) => {
    window.prksSanitizeMarkdownPreviewHtml = (html: string) => html
    const { body } = new DOMParser().parseFromString(renderNoteMarkdown(quoteMarkup(quote, 'pdf:a', 'A')), 'text/html')
    delete window.prksSanitizeMarkdownPreviewHtml
    const shown = body.querySelector('blockquote p')!
    expect(shown.textContent).toBe(quote)
    expect(shown.children).toHaveLength(0)
  })

  it('quotes each paragraph and ends with the link', () => {
    expect(quoteMarkup('First line\nsecond line\n\nNext one.', 'passage:PS-1', 'Chalmers 1995, p. 4')).toBe([
      '> First line  ', '> second line', '>', '> Next one.', '>', '> ([[passage:PS-1|Chalmers 1995, p. 4]])',
    ].join('\n'))
  })

  it('keeps marks of the text as text and the link whole', () => {
    expect(quoteMarkup('# 5 * x [1] <b> $y$ [[Work]]\n- z\n1. w &amp;', 'pdf:a', 'A [B] | C')).toBe([
      '> \\# 5 \\* x \\[1\\] \\<b> \\$y\\$ \\[\\[Work\\]\\]  ', '> \\- z  ', '> 1\\. w \\&amp;', '>', '> ([[pdf:a|A B C]])',
    ].join('\n'))
  })
})
