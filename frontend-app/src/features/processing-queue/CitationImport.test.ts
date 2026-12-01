import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { importFormat, parseImportPreview, parseImportResult } from '../../api/works-import'
import CitationImport from './CitationImport.vue'

afterEach(() => {
  vi.unstubAllGlobals()
})

const BIB = '@article{a, title={One}}\n@book{b, title={Two}, isbn={9780306406157}}\n@misc{c, title={Three}}\n@misc{broken, title={\n'

function entry(number: number, title: string, extra: Record<string, unknown> = {}) {
  return {
    number, line: number, key: `k${number}`, entry_type: 'misc', fields: { title, doc_type: 'misc' },
    skipped: [], duplicate: null, duplicate_of_entry: null, ...extra,
  }
}

const PREVIEW = {
  format: 'bibtex',
  entries: [
    entry(1, 'One', { skipped: ['month'] }),
    entry(2, 'Two', { duplicate: { work_id: 'W-OLD', title: 'Two (owned)', identifier: 'isbn' } }),
    entry(3, 'Three'),
  ],
  errors: [{ number: 4, line: 4, key: 'broken', message: 'The { opened here is never closed.' }],
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function choose(wrapper: ReturnType<typeof mount>, name = 'refs.bib', text = BIB): Promise<void> {
  const input = wrapper.get('[data-citation-import-picker]')
  Object.defineProperty(input.element, 'files', { value: [new File([text], name)], configurable: true })
  await input.trigger('change')
  await flushPromises()
}

describe('works-import client', () => {
  it('reads the format from the file name', () => {
    expect(importFormat('refs.RIS')).toBe('ris')
    expect(importFormat('refs.bib')).toBe('bibtex')
    expect(importFormat('refs.txt')).toBe('bibtex')
  })

  it('refuses answers it cannot read', () => {
    expect(parseImportPreview(PREVIEW).entries).toHaveLength(3)
    for (const bad of [null, {}, { ...PREVIEW, format: 'csv' }, { ...PREVIEW, entries: [{ number: 1 }] }]) {
      expect(() => parseImportPreview(bad)).toThrow()
    }
    expect(() => parseImportResult({ created: [{ number: 1, work_id: '' }] })).toThrow()
  })
})

describe('CitationImport', () => {
  it('previews a file, keeps duplicates out, and imports the chosen entries', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/works/import-preview'
      ? answer(200, PREVIEW)
      : answer(200, { created: [{ number: 3, work_id: 'W-3' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport)
    await choose(wrapper)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ format: 'bibtex', text: BIB })

    const review = wrapper.get('[data-citation-import-review]')
    expect(review.get('[data-citation-import-summary]').text()).toBe('refs.bib: 3 entries, 1 not readable.')
    expect(review.get('[data-citation-import-failures]').text()).toBe('Entry 4 (broken), line 4: The { opened here is never closed.')
    const box = (n: number) => review.get(`[data-citation-import-entry="${n}"] input`).element as HTMLInputElement
    expect([box(1).checked, box(2).checked, box(3).checked]).toEqual([true, false, true])
    expect(box(2).disabled).toBe(true)
    expect(review.get('[data-citation-import-entry="2"] [data-citation-import-duplicate] a').attributes('href')).toBe('#/works/W-OLD')
    expect(review.get('[data-citation-import-entry="1"]').text()).toContain('Not imported: month')

    await review.get('[data-citation-import-entry="1"] input').setValue(false)
    await review.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ format: 'bibtex', text: BIB, entries: [3] })
    expect(wrapper.find('[data-citation-import-review]').exists()).toBe(false)
    expect(wrapper.get('[data-citation-import-created] a').attributes('href')).toBe('#/works/W-3')
    expect(wrapper.get('[data-citation-import-created]').text()).toBe('Imported Three.')
  })

  it('shows a refusal and keeps the review', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/works/import-preview'
      ? answer(200, PREVIEW)
      : answer(409, { error: 'An entry matches a Work already in this Library.', code: 'IMPORT_DUPLICATE' })))
    const wrapper = mount(CitationImport)
    await choose(wrapper, 'refs.ris')
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-citation-import-error]').text()).toBe('An entry matches a Work already in this Library.')
    expect(wrapper.find('[data-citation-import-review]').exists()).toBe(true)
  })
})
