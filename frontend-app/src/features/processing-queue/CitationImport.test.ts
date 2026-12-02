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

  it('shows a refusal, keeps the review, and marks the refused duplicates', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/works/import-preview'
      ? answer(200, { ...PREVIEW, entries: [...PREVIEW.entries, entry(5, 'Five')] })
      : answer(409, {
        error: 'An entry matches a Work already in this Library.', code: 'IMPORT_DUPLICATE',
        duplicates: [{ number: 1, work_id: 'W-NEW' }, { number: 5, entry: 3 }],
      }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport)
    await choose(wrapper, 'refs.ris')
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-citation-import-error]').text()).toBe('An entry matches a Work already in this Library.')
    const review = wrapper.get('[data-citation-import-review]')
    const box = (n: number) => review.get(`[data-citation-import-entry="${n}"] input`).element as HTMLInputElement
    expect([1, 3, 5].map((n) => [box(n).checked, box(n).disabled])).toEqual([[false, true], [true, false], [false, true]])
    expect(review.get('[data-citation-import-entry="1"] [data-citation-import-duplicate] a').attributes('href')).toBe('#/works/W-NEW')
    expect(review.get('[data-citation-import-entry="5"] [data-citation-import-duplicate]').text()).toBe('Same DOI or ISBN as entry 3.')
    await review.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)).entries).toEqual([3])
  })

  it('does not offer the same import again when PRKS did not confirm it', async () => {
    for (const reply of [() => { throw new TypeError('offline') }, () => answer(502, {}), () => answer(200, { created: 'x' })]) {
      const fetchMock = vi.fn(async (url: string) => url === '/api/works/import-preview' ? answer(200, PREVIEW) : reply())
      vi.stubGlobal('fetch', fetchMock)
      const wrapper = mount(CitationImport)
      await choose(wrapper)
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-citation-import-error]').text()).toBe(
        'PRKS did not confirm the import, so some entries may have been imported. '
        + 'Choose the file again: entries with a DOI or ISBN now in this Library are marked.')
      expect(wrapper.find('[data-citation-import-review]').exists()).toBe(false)
      expect(wrapper.find('[data-citation-import-run]').exists()).toBe(false)
      wrapper.unmount()
    }
  })

  it('marks the offline caches changed for every import sent, even a refused or lost one', async () => {
    const marks = vi.fn()
    vi.stubGlobal('prksMarkProcessingImportChanged', marks)
    const replies = [
      () => answer(200, { created: [{ number: 1, work_id: 'W-1' }] }),
      () => answer(409, { error: 'Refused.', code: 'IMPORT_DUPLICATE' }),
      () => { throw new TypeError('offline') },
    ]
    for (const reply of replies) {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/works/import-preview' ? answer(200, PREVIEW) : reply()))
      const wrapper = mount(CitationImport)
      await choose(wrapper)
      expect(marks).toHaveBeenCalledTimes(replies.indexOf(reply))
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      wrapper.unmount()
    }
    expect(marks).toHaveBeenCalledTimes(3)
  })
})
