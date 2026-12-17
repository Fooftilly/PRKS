import { defineComponent, h, nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PageLabelsForm from './PageLabelsForm.vue'
import { dialogsClosed, provideDialogId, resetDialogsForTest } from '../../modal/dialogs'
import { installCoordinator, removeCoordinator, type Send } from '../../api/coordinator.fixtures'
import { pageLabelsBridge, resetPageLabelsForTest } from './session'

type Form = InstanceType<typeof PageLabelsForm>

const WORK = { id: `W-${'A'.repeat(32)}`, title: 'Critique' }
const ROMAN = { page_index: 0, style: 'roman_lower', prefix: '', first_number: 1 }
const BODY = { page_index: 4, style: 'decimal', prefix: '', first_number: 1 }
const DOCUMENT = '0123456789abcdef'

function state(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    work_id: WORK.id,
    asset_id: `AS-${'B'.repeat(32)}`,
    page_count: 8,
    revision: 0,
    document_version: DOCUMENT,
    source: 'none',
    ranges: [],
    native_ranges: [],
    pdf_current: true,
    ...changes,
  }
}

let wrapper: VueWrapper | null = null
let answers: Array<{ status: number, body: unknown }> = []
let fetchMock: ReturnType<typeof vi.fn>
const closeModals = vi.fn(() => dialogsClosed())
const workChanged = vi.fn()
const PROJECTIONS = [
  'prksMarkWorkBrowseDisplayChanged', 'prksMarkFoldersDomainChanged',
  'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged',
  'prksPassageSourceChanged',
] as const
const projections = vi.fn()

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

function request(index: number): { url: string, method: string, body: Record<string, unknown> | null } {
  const [url, init] = fetchMock.mock.calls[index] as unknown as [string, RequestInit]
  return { url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null }
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) throw new Error(`no #${id}`)
  return el as T
}

function rangePages(): string[] {
  return [...document.querySelectorAll('[data-prks-role="page-labels-ranges"] > li')]
    .map((item) => (item.querySelector('input') as HTMLInputElement).value)
}

function preview(): string[] {
  return [...document.querySelectorAll('[data-prks-role="page-labels-preview"] > li')].map((item) => item.textContent ?? '')
}

function type(el: Element, value: string): void {
  (el as HTMLInputElement).value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

async function open(first: Record<string, unknown>, pageNumber = 5): Promise<void> {
  answers.push({ status: 200, body: first })
  const form = wrapper!.findComponent(PageLabelsForm).vm as unknown as Form
  expect(pageLabelsBridge().open(WORK, { pageNumber })).toBe(true)
  await form.prepare()
  await flush()
}

async function click(id: string): Promise<void> {
  byId<HTMLButtonElement>(id).click()
  await flush()
}

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>'
  answers = []
  fetchMock = vi.fn(async () => {
    const next = answers.shift()
    if (!next) throw new Error('unexpected request')
    if (next.status === 0) throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(next.body), { status: next.status })
  })
  vi.stubGlobal('fetch', fetchMock)
  installCoordinator(fetchMock as unknown as Send)
  const w = window as unknown as {
    closeModals?: () => void, openModal?: () => void, prksOfflineMarkEntityChanged?: typeof workChanged,
  }
  w.closeModals = closeModals
  w.openModal = vi.fn()
  w.prksOfflineMarkEntityChanged = workChanged
  for (const name of PROJECTIONS) {
    (window as unknown as Record<string, () => void>)[name] = () => projections(name)
  }
  closeModals.mockClear()
  workChanged.mockClear()
  projections.mockClear()
  const Host = defineComponent({
    setup() {
      provideDialogId('page-labels-modal')
      return () => h(PageLabelsForm)
    },
  })
  wrapper = mount(Host, { attachTo: '#host' })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  removeCoordinator()
  resetDialogsForTest()
  resetPageLabelsForTest()
  vi.unstubAllGlobals()
})

describe('PageLabelsForm', () => {
  it('reads the Work and shows no ranges for a PDF without labels', async () => {
    await open(state())
    expect(request(0)).toMatchObject({ url: `/api/works/${WORK.id}/page-labels`, method: 'GET' })
    expect(document.querySelector('[data-prks-role="page-labels-empty"]')).not.toBeNull()
    expect(document.querySelector('[data-prks-role="page-labels-here"]')!.textContent).toContain('PDF page 5 of 8')
    expect(preview()).toEqual(['PDF pages 1 to 8: no label'])
    expect(document.getElementById('page-labels-reset-btn')).toBeNull()
  })

  it('jumps to the current range and maps previews by page after a row moves', async () => {
    await open(state({ ranges: [ROMAN, BODY] }), 6)
    const fields = document.querySelectorAll<HTMLInputElement>('[id^="page-labels-page-"]')
    await click('page-labels-edit-current')
    expect(document.activeElement).toBe(fields[1])
    expect(fields[1].closest('li')?.getAttribute('aria-current')).toBe('true')
    type(fields[0], '7')
    await flush()
    const previewRows = document.querySelectorAll('[data-prks-role="page-labels-preview"] li')
    expect(previewRows[0].querySelector('button')).toBeNull()
    previewRows[2].querySelector('button')!.click()
    await flush()
    expect(document.activeElement).toBe(fields[0])
    type(fields[0], '5')
    await flush()
    expect(document.getElementById('page-labels-edit-current')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('numbers from the current page and saves the mapping', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    expect(rangePages()).toEqual(['5'])
    expect(preview()).toEqual(['PDF pages 1 to 4: no label', 'PDF pages 5 to 8: 1 to 4'])
    const saved = state({ revision: 1, source: 'custom', ranges: [BODY], pdf_current: false })
    answers.push({ status: 200, body: saved })
    const shown: Array<string[] | null> = []
    const stop = pageLabelsBridge().watch(WORK.id, (labels) => shown.push(labels))
    answers.push({ status: 200, body: saved })
    await click('page-labels-save-btn')
    const put = fetchMock.mock.calls.map((_call, index) => request(index)).find((call) => call.method === 'PUT')
    expect(put?.body).toEqual({ base_revision: 0, base_document_version: DOCUMENT, ranges: [BODY] })
    expect(closeModals).toHaveBeenCalledTimes(1)
    expect(shown.at(-1)).toEqual(['', '', '', '', '1', '2', '3', '4'])
    expect(workChanged.mock.calls).toEqual([['work', WORK.id, { refill: true }]])
    expect(projections.mock.calls.map(([name]) => name)).toEqual([...PROJECTIONS])
    stop()
  })

  it('edits Roman front matter before the body and previews it', async () => {
    await open(state({ source: 'custom', revision: 3, ranges: [BODY] }))
    await click('page-labels-add-btn')
    const added = [...document.querySelectorAll('[data-prks-role="page-labels-ranges"] > li')]
      .find((item) => (item.querySelector('input') as HTMLInputElement).value === '6')!
    type(added.querySelector('input')!, '1')
    added.querySelector<HTMLInputElement>('input[value="roman_lower"]')!.click()
    await flush()
    expect(preview()).toEqual(['PDF pages 1 to 4: i to iv', 'PDF pages 5 to 8: 1 to 4'])
    answers.push({ status: 200, body: state({ source: 'custom', revision: 4, ranges: [ROMAN, BODY] }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 3, base_document_version: DOCUMENT, ranges: [ROMAN, BODY] })
  })

  it('keeps numbering choices independent and previews the selected sample before save', async () => {
    await open(state({ source: 'custom', ranges: [ROMAN, BODY] }), 5)
    const [front, body] = document.querySelectorAll('[role="radiogroup"]')
    expect(front.querySelectorAll('input[type="radio"]')).toHaveLength(6)
    expect(front.querySelector<HTMLInputElement>(':checked')!.value).toBe('roman_lower')
    body.querySelector<HTMLInputElement>('[value="alpha_upper"]')!.click()
    await flush()
    expect(preview()).toEqual(['PDF pages 1 to 4: i to iv', 'PDF pages 5 to 8: A to D'])
    expect(front.querySelector<HTMLInputElement>(':checked')!.value).toBe('roman_lower')
    body.querySelector<HTMLInputElement>('[value="none"]')!.click()
    await flush()
    const range = body.closest('li')!
    expect(range.querySelector<HTMLInputElement>('[id^="page-labels-first-"]')!.disabled).toBe(true)
    expect(range.querySelector('label[for^="page-labels-prefix-"]')!.textContent).toBe('Text')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('links each error to its own field and takes the reader back to the first remaining error', async () => {
    await open(state({ source: 'custom', ranges: [ROMAN, BODY] }), 5)
    const row = document.querySelectorAll('.prks-page-labels__range')[1]
    const [page, prefix, first] = row.querySelectorAll<HTMLInputElement>('input[type="text"]')
    const description = (input: HTMLInputElement) => byId(input.getAttribute('aria-describedby')!).textContent
    expect(description(first)).toContain('100000')
    type(first, '0')
    type(prefix, 'A\u007f')
    type(page, '1')
    await flush()
    expect(description(page)).toContain('Another range')
    expect(description(prefix)).toContain('prefix')
    expect(description(first)).toContain('start number')
    expect(row.querySelectorAll('[aria-invalid="true"]')).toHaveLength(3)
    const jump = document.querySelector<HTMLButtonElement>('.prks-page-labels__preview button')!
    for (const [input, value] of [[page, '5'], [prefix, 'A'], [first, '2']] as const) {
      jump.click()
      await flush()
      expect(document.activeElement).toBe(input)
      type(input, value)
      await flush()
      expect(input.hasAttribute('aria-invalid')).toBe(false)
    }
    expect(jump.isConnected).toBe(false)
    expect(description(first)).toContain('100000')
    expect(byId<HTMLButtonElement>('page-labels-save-btn').disabled).toBe(false)
  })

  it('keeps the remove glyph and the starting page in its accessible name without icons', async () => {
    vi.stubGlobal('prksIcon', undefined)
    await open(state({ source: 'custom', ranges: [BODY] }), 5)
    const remove = document.querySelector<HTMLButtonElement>('.prks-page-labels__remove')!
    expect(remove.textContent).toBe('×')
    expect(remove.getAttribute('aria-label')).toBe('Remove the range from PDF page 5')
  })

  it('moves focus to the remaining range or Add range after removing a row', async () => {
    await open(state({ source: 'custom', ranges: [ROMAN, BODY] }), 5)
    const remove = () => document.querySelector<HTMLButtonElement>('.prks-page-labels__remove')!.click()
    remove()
    await flush()
    expect(document.activeElement).toBe(document.querySelector('[id^="page-labels-page-"]'))
    remove()
    await flush()
    expect(document.activeElement).toBe(byId('page-labels-add-btn'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('labels one page and resumes the numbering', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [{ ...BODY, page_index: 0 }] }), 4)
    await click('page-labels-label-here-btn')
    const text = byId<HTMLInputElement>(document.activeElement!.id)
    expect(text.value).toBe('4')
    type(text, '3a')
    await flush()
    expect(preview()).toEqual(['PDF pages 1 to 3: 1 to 3', 'PDF page 4: 3a', 'PDF pages 5 to 8: 4 to 7'])
  })

  it('keeps the label of this page when another range has an error', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [{ ...BODY, page_index: 0 }] }), 2)
    await click('page-labels-add-btn')
    const added = [...document.querySelectorAll('[data-prks-role="page-labels-ranges"] > li')]
      .find((item) => (item.querySelector('input') as HTMLInputElement).value !== '1')!
    type(added.querySelector('input')!, '99')
    await flush()
    expect(added.querySelector('[role="alert"]')).not.toBeNull()
    await click('page-labels-label-here-btn')
    expect(byId<HTMLInputElement>(document.activeElement!.id).value).toBe('2')
    expect(rangePages()).toContain('99')
  })

  it('warns about duplicate labels and still saves', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [{ ...BODY, page_index: 0 }, BODY] }))
    const warning = document.querySelector('[data-prks-role="page-labels-duplicates"]')!
    expect(warning.textContent).toContain('1: PDF pages 1, 5')
    expect(byId<HTMLButtonElement>('page-labels-save-btn').disabled).toBe(false)
  })

  it('refuses two ranges on one page until one is corrected', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [ROMAN, BODY] }))
    const second = document.querySelectorAll('[data-prks-role="page-labels-ranges"] > li')[1]
    type(second.querySelector('input')!, '1')
    await flush()
    expect(second.querySelector('[role="alert"]')!.textContent).toBe('Another range starts on PDF page 1.')
    expect(byId<HTMLButtonElement>('page-labels-save-btn').disabled).toBe(true)
    type(second.querySelector('input')!, '3')
    await flush()
    expect(byId<HTMLButtonElement>('page-labels-save-btn').disabled).toBe(false)
  })

  it('goes back to the labels of the uploaded PDF with ranges: null', async () => {
    await open(state({ source: 'custom', revision: 2, ranges: [BODY], native_ranges: [ROMAN] }))
    await click('page-labels-reset-btn')
    expect(rangePages()).toEqual(['1'])
    answers.push({ status: 200, body: state({ source: 'pdf', revision: 3, ranges: [ROMAN], native_ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 2, base_document_version: DOCUMENT, ranges: null })
  })

  it('sends an empty mapping for Remove all ranges when PRKS shows no labels of the uploaded PDF', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [BODY] }))
    await click('page-labels-clear-btn')
    answers.push({ status: 200, body: state({ source: 'custom', revision: 2 }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 1, base_document_version: DOCUMENT, ranges: [] })
  })

  it('offers the labels of the uploaded PDF for a custom mapping when PRKS shows none of them', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [BODY] }))
    await click('page-labels-reset-btn')
    expect(rangePages()).toEqual([])
    expect(byId<HTMLButtonElement>('page-labels-reset-btn').disabled).toBe(true)
    answers.push({ status: 200, body: state({ revision: 2 }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 1, base_document_version: DOCUMENT, ranges: null })
  })

  it('saves a custom mapping that equals the shown labels of the uploaded PDF as its own ranges', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [ROMAN], native_ranges: [ROMAN] }))
    expect(byId<HTMLButtonElement>('page-labels-reset-btn').disabled).toBe(false)
    answers.push({ status: 200, body: state({ source: 'custom', revision: 1, ranges: [ROMAN], native_ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 1, base_document_version: DOCUMENT, ranges: [ROMAN] })
  })

  it('keeps the labels of the uploaded PDF on a save that changes nothing', async () => {
    await open(state({ source: 'pdf', ranges: [ROMAN], native_ranges: [ROMAN] }))
    answers.push({ status: 200, body: state({ source: 'pdf', ranges: [ROMAN], native_ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 0, base_document_version: DOCUMENT, ranges: null })
  })

  it('offers no labels of the uploaded PDF when the PDF has none and no mapping is saved', async () => {
    await open(state())
    expect(document.getElementById('page-labels-reset-btn')).toBeNull()
  })

  it('removes the labels PRKS does not show from a PDF that has no saved mapping', async () => {
    await open(state())
    const clear = byId<HTMLButtonElement>('page-labels-clear-btn')
    expect(clear.disabled).toBe(false)
    await click('page-labels-clear-btn')
    expect(clear.disabled).toBe(true)
    answers.push({ status: 200, body: state({ source: 'custom', revision: 1 }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 0, base_document_version: DOCUMENT, ranges: [] })
  })

  it('goes from an empty mapping back to the labels of the uploaded PDF and to the empty mapping again', async () => {
    await open(state())
    await click('page-labels-clear-btn')
    await click('page-labels-reset-btn')
    expect(document.getElementById('page-labels-reset-btn')).toBeNull()
    expect(byId<HTMLButtonElement>('page-labels-clear-btn').disabled).toBe(false)
    answers.push({ status: 200, body: state() })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 0, base_document_version: DOCUMENT, ranges: null })
  })

  it('offers the labels of the uploaded PDF once a PDF without shown labels has a range', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    await click('page-labels-reset-btn')
    expect(rangePages()).toEqual([])
    answers.push({ status: 200, body: state() })
    await click('page-labels-save-btn')
    expect(request(1).body).toMatchObject({ ranges: null })
  })

  it('removes every range and offers no way to keep the labels out of the PDF file', async () => {
    await open(state({ source: 'pdf', revision: 1, ranges: [ROMAN], native_ranges: [ROMAN] }))
    await click('page-labels-clear-btn')
    expect(document.querySelector('input[type="checkbox"]')).toBeNull()
    expect(document.querySelector('[data-prks-role="page-labels-write"]')!.textContent)
      .toContain('PRKS writes the saved labels into the PDF file')
    answers.push({ status: 200, body: state({ source: 'custom', revision: 2, native_ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    expect(request(1).body).toEqual({ base_revision: 1, base_document_version: DOCUMENT, ranges: [] })
  })

  it('keeps a row with an error when a quick action changes the ranges', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [ROMAN, { ...BODY, prefix: 'A-' }] }))
    const second = document.querySelectorAll('[data-prks-role="page-labels-ranges"] > li')[1]
    type(second.querySelector('input')!, '99')
    await flush()
    await click('page-labels-number-here-btn')
    expect(rangePages()).toEqual(['1', '5', '99'])
    const kept = document.querySelectorAll('[data-prks-role="page-labels-ranges"] > li')[2]
    expect((kept.querySelectorAll('input')[1] as HTMLInputElement).value).toBe('A-')
    expect(byId<HTMLButtonElement>('page-labels-save-btn').disabled).toBe(true)
  })

  it('refuses a prefix PRKS cannot store', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [ROMAN] }))
    const row = document.querySelector('[data-prks-role="page-labels-ranges"] > li')!
    type(row.querySelectorAll('input')[1], 'A\u2028B')
    await flush()
    expect(row.querySelector('[role="alert"]')!.textContent).toBe('A prefix cannot hold line breaks or control characters.')
    expect(byId<HTMLButtonElement>('page-labels-save-btn').disabled).toBe(true)
  })

  it('closes when a save without an answer was stored', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 0, body: null })
    answers.push({ status: 200, body: state({ source: 'custom', revision: 1, ranges: [BODY], pdf_current: false }) })
    await click('page-labels-save-btn')
    expect(closeModals).toHaveBeenCalledTimes(1)
    expect(workChanged.mock.calls).toEqual([['work', WORK.id, { refill: true }]])
  })

  it('says nothing was saved when a save without an answer was not stored', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 0, body: null })
    answers.push({ status: 200, body: state() })
    await click('page-labels-save-btn')
    expect(closeModals).not.toHaveBeenCalled()
    expect(byId('page-labels-error').textContent).toContain('Nothing was saved.')
    expect(rangePages()).toEqual(['5'])
    expect(workChanged).not.toHaveBeenCalled()
    expect(projections).not.toHaveBeenCalled()
  })

  it('does not confirm a reset that was not stored when the custom mapping has the same ranges', async () => {
    const custom = state({ source: 'custom', revision: 1 })
    await open(custom)
    await click('page-labels-reset-btn')
    answers.push({ status: 502, body: null })
    answers.push({ status: 200, body: custom })
    await click('page-labels-save-btn')
    expect(request(1).body).toMatchObject({ ranges: null })
    expect(closeModals).not.toHaveBeenCalled()
    expect(byId('page-labels-error').textContent).toContain('Nothing was saved.')
    expect(workChanged).not.toHaveBeenCalled()
  })

  it('does not confirm an empty mapping that was not stored when the PDF shows no labels', async () => {
    await open(state())
    await click('page-labels-clear-btn')
    answers.push({ status: 502, body: null })
    answers.push({ status: 200, body: state() })
    await click('page-labels-save-btn')
    expect(request(1).body).toMatchObject({ ranges: [] })
    expect(closeModals).not.toHaveBeenCalled()
    expect(byId('page-labels-error').textContent).toContain('Nothing was saved.')
    expect(workChanged).not.toHaveBeenCalled()
  })

  it.each([
    ['a reset', 'page-labels-reset-btn', state({ source: 'custom', revision: 1 }), state({ revision: 2 })],
    ['an empty mapping', 'page-labels-clear-btn', state(), state({ source: 'custom', revision: 1 })],
  ])('closes when %s without an answer was stored', async (_name, button, before, after) => {
    await open(before)
    await click(button)
    answers.push({ status: 502, body: null })
    answers.push({ status: 200, body: after })
    await click('page-labels-save-btn')
    expect(closeModals).toHaveBeenCalledTimes(1)
    expect(workChanged.mock.calls).toEqual([['work', WORK.id, { refill: true }]])
  })

  it('reports the numbering of another PDF instead of a stored save', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 502, body: null })
    answers.push({ status: 200, body: state({ source: 'custom', revision: 1, ranges: [BODY], document_version: 'another' }) })
    await click('page-labels-save-btn')
    expect(closeModals).not.toHaveBeenCalled()
    expect(workChanged).not.toHaveBeenCalled()
  })

  it('does not claim an outcome when PRKS answers neither the save nor the read', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 0, body: null })
    answers.push({ status: 0, body: null })
    await click('page-labels-save-btn')
    expect(byId('page-labels-error').textContent).toBe('PRKS did not answer. Open the page numbering again to see what is saved.')
    expect(rangePages()).toEqual(['5'])
  })

  it.each([
    ['an empty answer', 200, null],
    ['an answer in another shape', 200, { ok: true }],
    ['a gateway failure', 502, null],
    ['a server failure', 500, { error: 'PRKS could not complete the request.' }],
  ])('closes when a save with %s was stored', async (_name, status, body) => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status, body })
    answers.push({ status: 200, body: state({ source: 'custom', revision: 1, ranges: [BODY], pdf_current: false }) })
    await click('page-labels-save-btn')
    expect(request(2).method).toBe('GET')
    expect(closeModals).toHaveBeenCalledTimes(1)
    expect(workChanged.mock.calls).toEqual([['work', WORK.id, { refill: true }]])
  })

  it.each([
    ['a gateway failure', new Response('', { status: 502 })],
    ['an empty answer', new Response('', { status: 200 })],
  ])('reads back a save answered with %s after the dialog closed', async (_name, answer) => {
    answers.push({ status: 200, body: state() })
    const shown: Array<string[] | null> = []
    const stop = pageLabelsBridge().watch(WORK.id, (labels) => shown.push(labels))
    await flush()
    await open(state())
    await click('page-labels-number-here-btn')
    let release: (value: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    byId<HTMLButtonElement>('page-labels-save-btn').click()
    await flush()
    closeModals()
    closeModals.mockClear()
    answers.push({ status: 200, body: state({ source: 'custom', revision: 1, ranges: [BODY], pdf_current: false }) })
    release(answer)
    await flush()
    expect(shown.at(-1)).toEqual(['', '', '', '', '1', '2', '3', '4'])
    expect(workChanged.mock.calls).toEqual([['work', WORK.id, { refill: true }]])
    expect(closeModals).not.toHaveBeenCalled()
    stop()
  })

  it('keeps a newer save in the reader when an older read-back answers late', async () => {
    answers.push({ status: 200, body: state() })
    const shown: Array<string[] | null> = []
    const stop = pageLabelsBridge().watch(WORK.id, (labels) => shown.push(labels))
    await flush()
    await open(state())
    await click('page-labels-number-here-btn')
    let release: (value: Response) => void = () => {}
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 200 }))
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    await click('page-labels-save-btn')
    closeModals()
    const first = state({ source: 'custom', revision: 1, ranges: [BODY] })
    await open(first, 2)
    await click('page-labels-number-here-btn')
    answers.push({ status: 200, body: state({ source: 'custom', revision: 2, ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    const roman = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii']
    expect(shown.at(-1)).toEqual(roman)
    workChanged.mockClear()
    projections.mockClear()
    release(new Response(JSON.stringify(first), { status: 200 }))
    await flush()
    expect(shown.at(-1)).toEqual(roman)
    expect(workChanged.mock.calls).toEqual([['work', WORK.id, { refill: true }]])
    expect(projections.mock.calls.map(([name]) => name)).toEqual([...PROJECTIONS])
    stop()
  })

  it('shows a stored read-back when the read of a reader opened after it got no answer', async () => {
    answers.push({ status: 200, body: state() })
    const first: Array<string[] | null> = []
    const second: Array<string[] | null> = []
    const stop = pageLabelsBridge().watch(WORK.id, (labels) => first.push(labels))
    await flush()
    await open(state())
    await click('page-labels-number-here-btn')
    let release: (value: Response) => void = () => {}
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 200 }))
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    await click('page-labels-save-btn')
    answers.push({ status: 0, body: null })
    const stopSecond = pageLabelsBridge().watch(WORK.id, (labels) => second.push(labels))
    await flush()
    release(new Response(JSON.stringify(state({ source: 'custom', revision: 1, ranges: [BODY] })), { status: 200 }))
    await flush()
    const stored = ['', '', '', '', '1', '2', '3', '4']
    expect(first.at(-1)).toEqual(stored)
    expect(second.at(-1)).toEqual(stored)
    expect(closeModals).toHaveBeenCalledTimes(1)
    stop()
    stopSecond()
  })

  it('makes no read for a refusal that arrives after the dialog closed', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    let release: (value: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    byId<HTMLButtonElement>('page-labels-save-btn').click()
    await flush()
    closeModals()
    release(new Response(JSON.stringify({ error: 'The page labels changed.', code: 'PAGE_LABELS_STALE' }), { status: 409 }))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(workChanged).not.toHaveBeenCalled()
  })

  it('says nothing was saved when a gateway failure stored nothing', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 504, body: null })
    answers.push({ status: 200, body: state() })
    await click('page-labels-save-btn')
    expect(closeModals).not.toHaveBeenCalled()
    expect(byId('page-labels-error').textContent).toBe('PRKS could not complete the request. Nothing was saved.')
    expect(rangePages()).toEqual(['5'])
    expect(workChanged).not.toHaveBeenCalled()
    expect(projections).not.toHaveBeenCalled()
  })

  it('reads the mapping again when it changed elsewhere', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 409, body: { error: 'The page labels changed.', code: 'PAGE_LABELS_STALE' } })
    answers.push({ status: 200, body: state({ source: 'custom', revision: 5, ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    expect(closeModals).not.toHaveBeenCalled()
    expect(rangePages()).toEqual(['1'])
    expect(document.body.textContent).toContain('changed in another window')
    answers.push({ status: 200, body: state({ source: 'custom', revision: 6, ranges: [ROMAN] }) })
    await click('page-labels-save-btn')
    expect(request(3).body).toMatchObject({ base_revision: 5 })
  })

  it('shows a refusal and keeps the draft', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 400, body: { error: 'This file cannot be read as a PDF.', code: 'PAGE_LABELS_UNREADABLE' } })
    await click('page-labels-save-btn')
    expect(byId('page-labels-error').textContent).toBe('This file cannot be read as a PDF.')
    expect(rangePages()).toEqual(['5'])
    expect(closeModals).not.toHaveBeenCalled()
    expect(workChanged).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('offers a retry when the mapping cannot be read', async () => {
    const form = wrapper!.findComponent(PageLabelsForm).vm as unknown as Form
    pageLabelsBridge().open(WORK)
    await form.prepare()
    await flush()
    const failure = document.querySelector('[data-prks-role="page-labels-load-error"]')!
    expect(failure.textContent).toContain('Page numbering needs a connection to PRKS.')
    expect(document.getElementById('page-labels-save-btn')).toBeNull()
    answers.push({ status: 200, body: state() })
    ;(failure.querySelector('button') as HTMLButtonElement).click()
    await flush()
    expect(document.getElementById('page-labels-save-btn')).not.toBeNull()
  })

  it('says when PRKS answers the read in a form the dialog cannot read', async () => {
    await open({ unexpected: true })
    const failure = document.querySelector('[data-prks-role="page-labels-load-error"]')!
    expect(failure.textContent).toContain('PRKS answered in a form this page cannot read.')
  })

  it('says when PRKS answers the save in a form the dialog cannot read and nothing was saved', async () => {
    await open(state())
    await click('page-labels-number-here-btn')
    answers.push({ status: 200, body: { unexpected: true } })
    answers.push({ status: 200, body: state() })
    await click('page-labels-save-btn')
    expect(byId('page-labels-error').textContent)
      .toBe('PRKS answered in a form this page cannot read. Nothing was saved.')
  })

  it('says when the stored PDF is still being written', async () => {
    await open(state({ source: 'custom', revision: 1, ranges: [BODY], pdf_current: false }))
    expect(document.querySelector('[data-prks-role="page-labels-pending"]')).not.toBeNull()
  })

  it('ignores an answer that arrives after the dialog closed', async () => {
    let release: (value: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    const form = wrapper!.findComponent(PageLabelsForm).vm as unknown as Form
    pageLabelsBridge().open(WORK)
    const preparing = form.prepare()
    await flush()
    closeModals()
    release(new Response(JSON.stringify(state({ source: 'custom', ranges: [BODY] })), { status: 200 }))
    await preparing
    await flush()
    expect(document.querySelector('[data-prks-role="page-labels-ranges"]')).toBeNull()
  })
})
