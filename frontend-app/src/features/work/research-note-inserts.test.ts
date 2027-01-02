import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openNoteEditor } from '../../note-editor/test-support/open-note-editor'
import type { NoteSuggestions, NoteText } from '../../note-editor/types'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import researchLinksSource from '../../../../frontend/js/research-links.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import noteStateSource from '../../../../frontend/js/note-state.js?raw'
import workNotesStateSource from '../../../../frontend/js/work-notes-state.js?raw'
import worksSource from '../../../../frontend/js/components/works.js?raw'

type Editor = NoteText & { __prksOwnerCtx?: Ctx }
type Ctx = {
  setResource: (name: string, value: unknown) => void
  resourceTicket: () => unknown
  registerResource: (ticket: unknown, registration: { kind: string; value: unknown; suspendable: boolean; dispose: () => void }) => string
  beginRoute: (route: { name: string; params: object }) => number
}
const page = window as unknown as {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  prksCloseResearchPicker: () => void
  prksBuildWikiAutocompleteWorkList: (works: object[]) => unknown
  prksBuildWikiAutocompletePersonList: (persons: object[]) => unknown
  prksBuildWikiAutocompleteNoteList: (notes: object[]) => unknown
  prksReplaceWikiMarkersWithLinks: (text: string, works: unknown, persons: unknown, notes: unknown) => string
  prksLinksOfNoteText: (ctx: Ctx, text: string) => { type: string; href: string; name: string }[]
  prksWikiLinkHint: (cm: Editor) => NoteSuggestions
  prksPdfAnnLinkHint: (cm: Editor) => NoteSuggestions
  prksConceptLinkHint: (cm: Editor) => NoteSuggestions
  prksOpenConceptPicker: (cm: Editor) => void
  prksOpenArgumentPicker: (cm: Editor, work: { id: string }) => void
}

const works = [
  { id: 'W-1', title: 'Being and Time', linked_authors: 'Martin Heidegger', year: '1927', folder_id: 'F-1', last_opened_at: '2026-01-01 10:00:00' },
  { id: 'W-2', title: 'okafor2019', author_text: 'Okafor', published_date: '2019-04-02', last_opened_at: '2026-03-01 10:00:00' },
  { id: 'W-3', title: 'okafor2019' },
  { id: 'W-4', title: 'A [draft]\nin two lines' },
]
const create = vi.fn(async ({ kind, name }: { kind: string; name: string }) => ({ id: 'NEW', kind, name }))

beforeAll(() => {
  for (const source of [researchLinksSource, ownerResourceSource, tabContextSource, noteSaveSource, syncReconcileSource, noteStateSource, workNotesStateSource, worksSource]) page.eval(source)
})

const open: ReturnType<typeof openNoteEditor>[] = []
beforeEach(() => {
  vi.stubGlobal('prksIcon', () => '')
  vi.stubGlobal('prksRefreshIcons', () => {})
  vi.stubGlobal('prksGetPdfAnnotationHintList', () => [{ id: 'ANN1', displayText: 'p. 3' }])
  vi.stubGlobal('prksCreateArgumentFromWork', create)
  vi.stubGlobal('fetchArguments', async () => [])
  vi.stubGlobal('fetchFolders', async () => [{ id: 'F-1', title: 'Phenomenology' }])
  vi.stubGlobal('personDisplayName', (p: { first_name: string; last_name: string }) => `${p.first_name} ${p.last_name}`)
  create.mockClear()
})

afterEach(() => {
  page.prksCloseResearchPicker()
  page.prksDestroyAllTabContexts()
  open.splice(0).forEach((made) => made.destroy())
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

/** An editor with its caret at the end of the text. */
function editor(text: string): Editor {
  const made = openNoteEditor(text)
  open.push(made)
  const cm = made.codemirror
  cm.setCursor(cm.posFromIndex(text.length))
  return cm
}

function showEditor(ctx: Ctx, cm: Editor, workId = 'W-0') {
  ctx.registerResource(ctx.resourceTicket(), { kind: 'workNotes', value: { workId, editor: { codemirror: cm } }, suspendable: true, dispose: () => {} })
}

function openNotes(text: string) {
  const host = document.createElement('div')
  document.body.append(host)
  page.prksMountTabContext('main', host)
  const ctx = page.prksGetTabContext('main')
  const cm = editor(text)
  cm.__prksOwnerCtx = ctx
  showEditor(ctx, cm)
  ctx.setResource('wikiWorkList', page.prksBuildWikiAutocompleteWorkList(works))
  ctx.setResource('wikiPersonList', page.prksBuildWikiAutocompletePersonList([{ id: 'P-1', first_name: 'Ada', last_name: 'Beier' }]))
  ctx.setResource('conceptHintList', [{ id: 'C1', name: 'Care', aliases: [] }])
  ctx.setResource('argumentHintList', [{ id: 'A1', name: 'No self', kind: 'argument' }])
  return { ctx, cm }
}

function firstCompletion({ from, to, list }: NoteSuggestions) {
  return () => list[0].pick({ from, to })
}

/** Opens the picker, and returns the press on its record or on its "create" row. */
function picker(open: () => void, row: string, typed = '') {
  open()
  const input = document.querySelector<HTMLInputElement>('.prks-research-picker__q')!
  input.value = typed
  input.dispatchEvent(new Event('input', { bubbles: true }))
  const button = document.querySelector<HTMLButtonElement>(`#prks-research-picker [${row}]`)!
  return () => button.click()
}

const inserts: [string, string, (cm: Editor) => () => void, string][] = [
  ['a completed file link', 'See [[Bei', (cm) => firstCompletion(page.prksWikiLinkHint(cm)), 'See [[work:W-1|Being and Time]]'],
  ['a completed person link', 'See [[ada', (cm) => firstCompletion(page.prksWikiLinkHint(cm)), 'See [[person:P-1|Ada Beier]]'],
  ['a title with brackets', 'See [[A [d', (cm) => firstCompletion(page.prksWikiLinkHint(cm)), 'See [[work:W-4|A (draft) in two lines]]'],
  ['a completed annotation link', 'See [[pdf:ANN', (cm) => firstCompletion(page.prksPdfAnnLinkHint(cm)), 'See [[pdf:ANN1|p. 3]]'],
  ['a completed Concept', 'See [[concept:Ca', (cm) => firstCompletion(page.prksConceptLinkHint(cm)), 'See [[concept:Care]]'],
  ['a picked Concept', 'See ', (cm) => picker(() => page.prksOpenConceptPicker(cm), 'data-id="C1"'), 'See [[concept:Care]]'],
  ['a new Concept', 'See ', (cm) => picker(() => page.prksOpenConceptPicker(cm), 'data-create', 'Dread'), 'See [[concept:Dread]]'],
  ['a picked Argument', 'See ', (cm) => picker(() => page.prksOpenArgumentPicker(cm, { id: 'W1' }), 'data-id="A1"'), 'See [[argument:A1|No self]]'],
  ['a new Argument', 'See ', (cm) => picker(() => page.prksOpenArgumentPicker(cm, { id: 'W1' }), 'data-create="argument"', 'Guilt'), 'See [[argument:NEW|Guilt]]'],
  ['a new stance', 'See ', (cm) => picker(() => page.prksOpenArgumentPicker(cm, { id: 'W1' }), 'data-create="stance"', 'Guilt'), 'See [[argument:NEW|Guilt]]'],
]

const settled = () => new Promise((resolve) => setTimeout(resolve))

describe('an insert into Research Notes', () => {
  it.each(inserts)('writes %s at the cursor', async (_name, text, prepare, expected) => {
    const { cm } = openNotes(text)
    prepare(cm)()
    await settled()
    expect(cm.getValue()).toBe(expected)
  })

  it.each(inserts)('leaves the text alone for %s once another editor took the pane', async (_name, text, prepare) => {
    const { ctx, cm } = openNotes(text)
    const act = prepare(cm)
    const next = editor(text)
    showEditor(ctx, next)
    act()
    await settled()
    expect([cm.getValue(), next.getValue()]).toEqual([text, text])
    expect(create).not.toHaveBeenCalled()
  })

  it.each(inserts)('leaves the text alone for %s once the pane shows another page', async (_name, text, prepare) => {
    const { ctx, cm } = openNotes(text)
    const act = prepare(cm)
    ctx.beginRoute({ name: 'people', params: {} })
    act()
    await settled()
    expect(cm.getValue()).toBe(text)
    expect(create).not.toHaveBeenCalled()
  })

  it('creates the kind of record that was chosen, for the open file', async () => {
    const { cm } = openNotes('')
    picker(() => page.prksOpenArgumentPicker(cm, { id: 'W1' }), 'data-create="stance"', 'Guilt')()
    await settled()
    expect(create).toHaveBeenCalledWith({ kind: 'stance', name: 'Guilt', workId: 'W1', pages: '' })
  })
})

describe('the suggestions after "[["', () => {
  const rows = ({ list }: NoteSuggestions) => list.map(({ icon, name, detail }) => [icon, detail() ? `${name}, ${detail()}` : name])

  it('tells two files with one title apart', async () => {
    const { cm } = openNotes('[[okafor')
    expect(rows(page.prksWikiLinkHint(cm))).toEqual([['file-text', 'okafor2019, Okafor · 2019'], ['file-text', 'okafor2019']])
  })

  it('names the folder in an open list when the folders arrive', async () => {
    const { cm } = openNotes('[[being')
    const [row] = page.prksWikiLinkHint(cm).list
    expect(row.detail()).toBe('Martin Heidegger · 1927')
    await row.later
    expect(row.detail()).toBe('Martin Heidegger · 1927 · Phenomenology')
  })

  it('starts with the files opened last, without the file of the note', () => {
    const { ctx, cm } = openNotes('[[')
    const names = () => page.prksWikiLinkHint(cm).list.map(({ name }) => name)
    expect(names().slice(0, 2)).toEqual(['okafor2019', 'Being and Time'])
    showEditor(ctx, cm, 'W-2')
    expect(names()[0]).toBe('Being and Time')
  })

  it('offers the Notes by name, without the open one, and links to the chosen one by its id', () => {
    const { ctx, cm } = openNotes('[[plan')
    const [open, other] = ['1', '2'].map((digit) => 'N-' + digit.repeat(32))
    ctx.setResource('wikiNoteList', page.prksBuildWikiAutocompleteNoteList([
      { id: open, title: 'Plan of the talk' }, { id: other, title: 'Plan of the book' },
    ]))
    showEditor(ctx, cm, open)
    const completions = page.prksWikiLinkHint(cm)
    expect(rows(completions)).toEqual([['notebook-pen', 'Plan of the book, Note']])
    firstCompletion(completions)()
    expect(cm.getValue()).toBe(`[[note:${other}|Plan of the book]]`)
  })

  it('shows a link to a Note with the name that the Note has now', () => {
    const id = 'N-' + '2'.repeat(32)
    const link = page.prksReplaceWikiMarkersWithLinks(`[[note:${id}|Old name]]`, null, null, new Map([[id, 'New <name>']]))
    expect(link).toBe(`<a href="#/notes/${id}" class="wiki-link-internal">New &lt;name&gt;</a>`)
    expect(page.prksReplaceWikiMarkersWithLinks(`[[note:${id}|Old name]]`, null, null, null)).toContain('>Old name</a>')
  })

  it('names each record that a text links to once, in the order of the text', () => {
    const { ctx } = openNotes('')
    ctx.setResource('wikiNoteNames', new Map([['N-2', 'Plan of the book']]))
    ctx.setResource('argumentHintList', [{ id: 'A-1', name: 'No self', kind: 'argument' }])
    const text = '[[work:W-1|here]] [[note:N-2|Plan]] [[work:W-1]] [[nobody]] [[concept:care]] [[concept:unknown]] [[argument:A-1|x]]'
    expect(page.prksLinksOfNoteText(ctx, text).map((link) => [link.type, link.href, link.name])).toEqual([
      ['works', '#/works/W-1', 'here'],
      ['notes', '#/notes/N-2', 'Plan of the book'],
      ['concepts', '#/concepts/C1', 'Care'],
      ['arguments', '#/arguments/A-1', 'No self'],
    ])
  })

  it('names the alias that a Concept was found by', () => {
    const { ctx, cm } = openNotes('[[concept:sor')
    ctx.setResource('conceptHintList', [{ id: 'C1', name: 'Care', aliases: ['Sorge'] }])
    expect(rows(page.prksConceptLinkHint(cm))).toEqual([['lightbulb', 'Care, Also “Sorge”']])
  })
})
