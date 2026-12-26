import { beforeAll, describe, expect, it, vi } from 'vitest'
import researchLinksSource from '../../../../frontend/js/research-links.js?raw'
import worksSource from '../../../../frontend/js/components/works.js?raw'

type Row = { id: string; title: string; person?: boolean }
const page = window as unknown as {
  eval: (code: string) => void
  prksBuildWikiPersonMap: (persons: object[]) => unknown
  prksBuildWikiAutocompletePersonList: (persons: object[]) => Row[]
  prksLoadConceptsNamedByNote: (ctx: object, notes: object, work: object, generation: number) => Promise<void>
  prksRenderResearchNotesLinks: (text: string, refs: object, titles: object, persons?: unknown) => string
}

const people = [
  { id: 'P1', first_name: 'Judith', last_name: 'Butler' },
  { id: 'P2', first_name: 'Octavia', last_name: 'Butler' },
  { id: 'P3', first_name: 'Hannah', last_name: 'Arendt' },
  { id: 'P4', first_name: '', last_name: 'Plato' },
  { id: 'P5', first_name: 'John', last_name: 'Smith' },
  { id: 'P6', first_name: 'John', last_name: 'Smith' },
]

beforeAll(() => {
  vi.stubGlobal('personDisplayName', (p: { first_name: string; last_name: string }) => `${p.first_name} ${p.last_name}`.trim())
  for (const source of [researchLinksSource, worksSource]) page.eval(source)
})

function link(text: string, titles = {}) {
  const host = document.createElement('div')
  host.innerHTML = page.prksRenderResearchNotesLinks(text, {}, titles, page.prksBuildWikiPersonMap(people))
  return host.querySelector<HTMLElement>('.wiki-link-internal, .wiki-link-unresolved')!
}

it('paints an open preview again when another reader already brought the new Concept', async () => {
  const read = vi.fn()
  vi.stubGlobal('fetchConcepts', read)
  const wrap = document.createElement('div')
  wrap.innerHTML = '<div class="editor-preview-active">[[concept:Care]]</div>'
  const work = { id: 'W1', research_refs: { concepts: [{ id: 'C1', name: 'Care' }] } }
  const ctx = { getEntity: () => work, getResource: () => null, query: () => wrap }
  const notes = { editor: { value: () => '[[concept:Care]]', options: { previewRender: () => '<a>Care</a>' } } }
  await page.prksLoadConceptsNamedByNote(ctx, notes, work, 1)
  expect(wrap.querySelector('a')?.textContent).toBe('Care')
  expect(read).not.toHaveBeenCalled()
})

describe('a [[name]] link in Research Notes', () => {
  it.each([
    ['a display name', '[[hannah arendt]]', '#/people/P3'],
    ['a last name one Person has', '[[Arendt]]', '#/people/P3'],
    ['a Person with one name', '[[Plato|the teacher]]', '#/people/P4'],
  ])('opens the Person with %s', (_case, text, href) => {
    expect(link(text).getAttribute('href')).toBe(href)
  })

  it('opens the file when a file and a Person have the name', () => {
    expect(link('[[Plato]]', { plato: 'W1' }).getAttribute('href')).toBe('#/works/W1')
  })

  it.each(['[[Butler]]', '[[John Smith]]'])('chooses no one when several people match %s', (text) => {
    const shown = link(text)
    expect([shown.tagName, shown.title]).toEqual(['SPAN', '2 people have this name. Write the first and last name of one.'])
  })

  it('says that nothing has the name', () => {
    expect(link('[[Nobody]]').title).toBe('No file or person has this name')
  })

  it('offers each Person by name after "[["', () => {
    expect(page.prksBuildWikiAutocompletePersonList(people).map((row) => [row.title, row.person])).toContainEqual(['Hannah Arendt', true])
  })
})
