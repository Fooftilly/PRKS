import { expect, it } from 'vitest'
import { renderNoteMarkdown } from '../../note-markdown/render'
import { builtInTemplates, fillTemplate, templateFields, templateInsert, writingPlace } from './templates'

const CHAPTERS = [
  { title: 'Introduction', page: 12, pageName: 'p. 1' },
  { title: 'Part [[concept:Two]] <img src=x>', page: null, pageName: '' },
]
const ids = (chapters: typeof CHAPTERS, type: string) => builtInTemplates(chapters, type, 'W-1').map(({ id }) => id)

it('puts the template that suits the document type first', () => {
  expect(ids(CHAPTERS, 'book')).toEqual(['chapters', 'reading', 'summary', 'archive'])
  expect(ids(CHAPTERS, 'article')).toEqual(['reading', 'chapters', 'summary', 'archive'])
  expect(ids(CHAPTERS, 'unpublished')[0]).toBe('archive')
  expect(ids(CHAPTERS, 'online')[0]).toBe('summary')
})

it('does not offer chapters for a PDF without an outline', () => {
  expect(ids([], 'book')).toEqual(['reading', 'summary', 'archive'])
})

it('links each chapter to its page, and lets no outline title make a link, a Concept or HTML', () => {
  const { body } = builtInTemplates(CHAPTERS, 'book', 'W-1')[0]!
  expect(body).toContain('## Introduction [[work:W-1#page=12|p. 1]]\n')
  expect(body).toContain('## Part \\[\\[concept:Two\\]\\] \\<img src=x>\n')
})

it('fills the fields as plain text on one line', () => {
  const fields = templateFields(
    { linked_authors: '', primary_author: 'A. Writer', published_date: '1904' }, 'On `Tides`\n## and [[Moons]]')
  expect(fillTemplate('{{title}} / {{ Author }} / {{year}} / {{other}}', fields))
    .toBe('On \\`Tides\\` ## and \\[\\[Moons\\]\\] / A. Writer / 1904 / {{other}}')
  expect(fields.date).toMatch(/\d{4}/)
})

it.each([
  'See https://example.org/a_b, www.example.org and ana@example.org',
  '==Marked== *and* **bold** _text_ ~~gone~~ `code` $x$ [[Work]] <b>b</b> &amp;',
  '# 1',
  '- One',
  '1. Introduction',
  'In C #',
])('shows "%s" as it is, from a field and as a chapter', (text) => {
  window.prksSanitizeMarkdownPreviewHtml = (html: string) => html
  const shown = (markdown: string) =>
    new DOMParser().parseFromString(renderNoteMarkdown(markdown), 'text/html').body.firstElementChild!
  const field = shown(fillTemplate('{{title}}', { title: text, author: '', year: '', date: '' }))
  const chapter = shown(builtInTemplates([{ title: text, page: null, pageName: '' }], 'book', 'W-1')[0]!.body)
  delete window.prksSanitizeMarkdownPreviewHtml
  for (const [element, tag] of [[field, 'P'], [chapter, 'H2']] as const) {
    expect(element.tagName).toBe(tag)
    expect(element.textContent).toBe(text)
    expect(element.children).toHaveLength(0)
  }
})

it('starts writing under the first heading, or in the first empty list item', () => {
  const [reading, summary] = builtInTemplates([], 'article', 'W-1')
  expect(reading!.body.slice(0, writingPlace(reading!.body))).toBe('## Claim\n\n')
  expect(summary!.body.slice(0, writingPlace(summary!.body))).toMatch(/\n\n1\. $/)
  expect(writingPlace('One line')).toBe(8)
})

function inserted(note: string, line: number, ch: number, text = '## A\n\n\n\n## B\n\n') {
  const lines = note.split('\n')
  const { from, to, text: put, writeAt } = templateInsert(lines, { line, ch }, text)
  const at = (place: typeof from) => lines.slice(0, place.line).reduce((sum, one) => sum + one.length + 1, 0) + place.ch
  const next = note.slice(0, at(from)) + put + note.slice(at(to))
  return { next, before: next.slice(0, at(from) + writeAt) }
}

it('is the whole text of an empty note', () => {
  expect(inserted('', 0, 0)).toEqual({ next: '## A\n\n\n\n## B\n\n', before: '## A\n\n' })
})

it('stands as a block of its own inside a text', () => {
  expect(inserted('One\nTwo', 0, 1, '## A').next).toBe('One\n\n## A\n\nTwo')
  expect(inserted('One\n\nTwo', 1, 0, '## A').next).toBe('One\n\n## A\n\nTwo')
  expect(inserted('One', 0, 3).next).toBe('One\n\n## A\n\n\n\n## B\n\n')
  expect(inserted('One\n\n  \nTwo', 2, 1, '## A').next).toBe('One\n\n## A\n\nTwo')
})
