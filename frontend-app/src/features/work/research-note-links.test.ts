import { beforeAll, describe, expect, it, vi } from 'vitest'
import researchLinksSource from '../../../../frontend/js/research-links.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import noteStateSource from '../../../../frontend/js/note-state.js?raw'
import workNotesStateSource from '../../../../frontend/js/work-notes-state.js?raw'
import worksSource from '../../../../frontend/js/components/works.js?raw'

type Row = { id: string; title: string; person?: boolean }
const page = window as unknown as {
  eval: (code: string) => void
  prksBuildWikiPersonMap: (persons: object[]) => unknown
  prksBuildWikiWorkMap: (works: object[]) => unknown
  prksBuildWikiAutocompletePersonList: (persons: object[]) => Row[]
  prksLoadConceptsNamedByNote: (ctx: object, notes: object, work: object, generation: number) => Promise<void>
  prksPreviewResearchRefs: (ctx: object, work: object) => object
  prksRenderResearchNotesLinks: (text: string, refs: object, works?: unknown, persons?: unknown) => string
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
  for (const source of [researchLinksSource, syncReconcileSource, noteStateSource, workNotesStateSource, worksSource]) page.eval(source)
})

function link(text: string, works: { id: string; title: string }[] = []) {
  const host = document.createElement('div')
  host.innerHTML = page.prksRenderResearchNotesLinks(text, {}, page.prksBuildWikiWorkMap(works), page.prksBuildWikiPersonMap(people))
  return host.querySelector<HTMLElement>('.wiki-link-internal, .wiki-link-unresolved')!
}

it('paints an open preview again when another reader already brought the new Concept', async () => {
  const read = vi.fn()
  vi.stubGlobal('fetchConceptsAfterNoteSave', read)
  const wrap = document.createElement('div')
  wrap.innerHTML = '<div class="editor-preview-active">[[concept:Care]]</div>'
  const work = { id: 'W1', research_refs: { concepts: [{ id: 'C1', name: 'Care' }] } }
  const ctx = { getEntity: () => work, getResource: () => null, query: () => wrap }
  const notes = { editor: { value: () => '[[concept:Care]]', options: { previewRender: () => '<a>Care</a>' } } }
  await page.prksLoadConceptsNamedByNote(ctx, notes, work, 1)
  expect(wrap.querySelector('a')?.textContent).toBe('Care')
  expect(read).not.toHaveBeenCalled()
})

it('links the new Concept when the editor still holds a deleted one of the same name', async () => {
  const held: Record<string, unknown> = { conceptHintList: [{ id: 'C-gone', name: 'Care' }] }
  const read = vi.fn(async () => [{ id: 'C-new', name: 'Care' }])
  vi.stubGlobal('fetchConceptsAfterNoteSave', read)
  vi.stubGlobal('prksResearchNotesMayPaint', () => true)
  const work = { id: 'W1', research_refs: { concepts: [] as object[] } }
  const notes = { workId: 'W1', editor: { value: () => '[[concept:Care]]', options: { previewRender: () => '' } } }
  const ctx = {
    getEntity: () => work, getResource: (name: string) => name === 'workNotes' ? notes : held[name],
    setResource: (name: string, value: unknown) => { held[name] = value }, query: () => null,
  }
  const target = () => {
    const host = document.createElement('div')
    host.innerHTML = page.prksRenderResearchNotesLinks('[[concept:Care]]', page.prksPreviewResearchRefs(ctx, work))
    return host.querySelector('a')?.getAttribute('href')
  }
  await page.prksLoadConceptsNamedByNote(ctx, notes, work, 1)
  await page.prksLoadConceptsNamedByNote(ctx, notes, work, 1)
  expect([target(), read.mock.calls.length]).toEqual(['#/concepts/C-new', 1])
  held.conceptHintList = [{ id: 'C-gone', name: 'Care' }]
  work.research_refs.concepts = [{ id: 'C-new', name: 'Care' }]
  expect(target()).toBe('#/concepts/C-new')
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
    expect(link('[[Plato]]', [{ id: 'W1', title: 'Plato' }]).getAttribute('href')).toBe('#/works/W1')
  })

  it.each([
    ['the present title of the file', '[[work:W-1|What Mary Didn’t Know]]', '#/works/W-1', 'What Mary Didn’t Know (1986)'],
    ['the present name of the person', '[[person:P-1|H. Arendt]]', '#/people/P-1', 'Hannah Arendt'],
    ['the written title of a merged or deleted file', '[[work:W-9|An old title]]', '#/works/W-9', 'An old title'],
    ['its id when the note has no name for it', '[[work:W-9]]', '#/works/W-9', 'work:W-9'],
  ])('shows %s for a link with an id', (_case, text, href, shown) => {
    const host = document.createElement('div')
    host.innerHTML = page.prksRenderResearchNotesLinks(text, {},
      page.prksBuildWikiWorkMap([{ id: 'W-1', title: 'What Mary Didn’t Know (1986)' }]),
      page.prksBuildWikiPersonMap([{ id: 'P-1', first_name: 'Hannah', last_name: 'Arendt' }]))
    const opened = host.querySelector('a')!
    expect([opened.getAttribute('href'), opened.textContent]).toEqual([href, shown])
  })

  it('opens no file silently when two have the title', () => {
    const opened = link('[[Okafor2019|the survey]]', [{ id: 'W-1', title: 'okafor2019' }, { id: 'W-2', title: 'Okafor2019' }])
    expect([opened.getAttribute('href'), opened.textContent, opened.title]).toEqual([
      '#/search?q=Okafor2019', 'the survey (?)', '2 files have this title. The link shows them, so you can choose one.'])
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
