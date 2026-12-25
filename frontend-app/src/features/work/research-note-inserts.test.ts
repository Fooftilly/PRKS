import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import researchLinksSource from '../../../../frontend/js/research-links.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import worksSource from '../../../../frontend/js/components/works.js?raw'

type Position = { line: number; ch: number }

/** The parts of CodeMirror that an insert touches, on one line of text. */
class Editor {
  static Pos = (line: number, ch: number): Position => ({ line, ch })
  __prksOwnerCtx?: Ctx
  focus = vi.fn()
  constructor(public text: string) {}
  getCursor = () => Editor.Pos(0, this.text.length)
  getLine = () => this.text
  replaceRange = (text: string, from: Position, to: Position) => {
    this.text = this.text.slice(0, from.ch) + text + this.text.slice(to.ch)
  }
}

type Completions = { list: { hint: (cm: Editor, data: unknown, item: unknown) => void }[] }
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
  prksWikiLinkHint: (cm: Editor) => Completions
  prksPdfAnnLinkHint: (cm: Editor) => Completions
  prksConceptLinkHint: (cm: Editor) => Completions
  prksOpenConceptPicker: (cm: Editor) => void
  prksOpenArgumentPicker: (cm: Editor, work: { id: string }) => void
}

const create = vi.fn(async ({ kind, name }: { kind: string; name: string }) => ({ id: 'NEW', kind, name }))

beforeAll(() => {
  for (const source of [researchLinksSource, ownerResourceSource, tabContextSource, noteSaveSource, worksSource]) page.eval(source)
})

beforeEach(() => {
  vi.stubGlobal('prksIcon', () => '')
  vi.stubGlobal('prksRefreshIcons', () => {})
  vi.stubGlobal('prksGetPdfAnnotationHintList', () => [{ id: 'ANN1', displayText: 'p. 3' }])
  vi.stubGlobal('prksCreateArgumentFromWork', create)
  vi.stubGlobal('fetchArguments', async () => [])
  create.mockClear()
})

afterEach(() => {
  page.prksCloseResearchPicker()
  page.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function showEditor(ctx: Ctx, cm: Editor) {
  ctx.registerResource(ctx.resourceTicket(), { kind: 'workNotes', value: { editor: { codemirror: cm } }, suspendable: true, dispose: () => {} })
}

function openNotes(text: string) {
  const host = document.createElement('div')
  document.body.append(host)
  page.prksMountTabContext('main', host)
  const ctx = page.prksGetTabContext('main')
  const cm = new Editor(text)
  cm.__prksOwnerCtx = ctx
  showEditor(ctx, cm)
  ctx.setResource('wikiWorkList', [{ id: 'W1', title: 'Being and Time' }])
  ctx.setResource('conceptHintList', [{ id: 'C1', name: 'Care', aliases: [] }])
  ctx.setResource('argumentHintList', [{ id: 'A1', name: 'No self', kind: 'argument' }])
  return { ctx, cm }
}

function firstCompletion(completions: Completions) {
  return (cm: Editor) => completions.list[0].hint(cm, completions, completions.list[0])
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

const inserts: [string, string, (cm: Editor) => (cm: Editor) => void, string][] = [
  ['a completed file link', 'See [[Bei', (cm) => firstCompletion(page.prksWikiLinkHint(cm)), 'See [[Being and Time]]'],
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
    prepare(cm)(cm)
    await settled()
    expect(cm.text).toBe(expected)
  })

  it.each(inserts)('leaves the text alone for %s once another editor took the pane', async (_name, text, prepare) => {
    const { ctx, cm } = openNotes(text)
    const act = prepare(cm)
    const next = new Editor(text)
    showEditor(ctx, next)
    act(cm)
    await settled()
    expect([cm.text, next.text]).toEqual([text, text])
    expect(create).not.toHaveBeenCalled()
  })

  it.each(inserts)('leaves the text alone for %s once the pane shows another page', async (_name, text, prepare) => {
    const { ctx, cm } = openNotes(text)
    const act = prepare(cm)
    ctx.beginRoute({ name: 'people', params: {} })
    act(cm)
    await settled()
    expect(cm.text).toBe(text)
    expect(create).not.toHaveBeenCalled()
  })

  it('creates the kind of record that was chosen, for the open file', async () => {
    const { cm } = openNotes('')
    picker(() => page.prksOpenArgumentPicker(cm, { id: 'W1' }), 'data-create="stance"', 'Guilt')()
    await settled()
    expect(create).toHaveBeenCalledWith({ kind: 'stance', name: 'Guilt', workId: 'W1', pages: '' })
  })
})
