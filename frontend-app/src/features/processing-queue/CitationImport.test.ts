import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { importFormat, parseImportPreview, parseImportResult } from '../../api/works-import'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import CitationImport from './CitationImport.vue'
import '../../../../frontend/js/research-links.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

const BIB = '@article{a, title={One}}\n@book{b, title={Two}, isbn={9780306406157}}\n@misc{c, title={Three}}\n@misc{broken, title={\n'

function entry(number: number, title: string, extra: Record<string, unknown> = {}) {
  return {
    number, line: number, key: `k${number}`, entry_type: 'misc', fields: { title, doc_type: 'misc' },
    skipped: [], keyword_fields: [], tags: [], authors: [], unknown_codes: [], duplicate: null, duplicate_of_entry: null, probable: null, probable_of_entry: null, ...extra,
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

const FOLDER = { id: 'F-0', title: 'Uncategorized' }
const NO_CHOICES = { folder_id: '', new_folder: '', keywords_as_tags: false, link_authors: false }

function keyOf(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.['PRKS-Request-Key']
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function choose(wrapper: ReturnType<typeof mount>, name = 'refs.bib', text: BlobPart = BIB): Promise<void> {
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
  it('labels the entire citation and shows a partial choice without counting duplicates', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, PREVIEW)))
    const view = mount(CitationImport, { props: { folders: [] } })
    await choose(view)
    const all = view.get('[data-citation-import-all]').element as HTMLInputElement
    expect(all.checked).toBe(true)
    expect(all.indeterminate).toBe(false)
    const first = view.get('[data-citation-import-entry="1"]')
    expect(first.get('label').text()).toContain('k1')
    await first.get('input').setValue(false)
    expect(all.indeterminate).toBe(true)
    await view.get('[data-citation-import-entry="3"] input').setValue(false)
    expect(all.indeterminate).toBe(false)
    expect(all.checked).toBe(false)
    expect(view.get('[data-citation-import-run]').attributes('disabled')).toBeDefined()
  })

  it('matches publisher and publication date even when the byline shows journal and year', async () => {
    const fields = { title: 'Estuaries', year: '1998', published_date: '1998-07-03', journal: 'Tides', publisher: 'Coast Press' }
    const entries = [...PREVIEW.entries, entry(5, 'Estuaries', { fields })]
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, { ...PREVIEW, entries })))
    const view = mount(CitationImport, { props: { folders: [] } })
    await choose(view, 'refs.ris')
    const filter = view.get('input[type="search"]')
    for (const term of ['Coast Press', 'Tides', '1998-07-03']) {
      await filter.setValue(term)
      expect(view.findAll('[data-citation-import-entry]')).toHaveLength(1)
      expect(view.get('[data-citation-import-entry="5"]').text()).toContain('Estuaries')
    }
    await view.get('[data-citation-only]').trigger('click')
    expect(view.get('[data-citation-import-run]').text()).toBe('Import 1 entry')
  })

  it('folds case like other name filters and keeps focus after selecting only the matches', async () => {
    const entries = [...PREVIEW.entries, entry(5, 'Große Straße')]
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, { ...PREVIEW, entries })))
    const view = mount(CitationImport, { props: { folders: [] }, attachTo: document.body })
    await choose(view)
    const filter = view.get('input[type="search"]')
    await filter.setValue('GROSSE STRASSE')
    expect(view.findAll('[data-citation-import-entry]').map(row => row.attributes('data-citation-import-entry'))).toEqual(['5'])
    expect(view.get('.prks-scope-line').text()).toMatch(/1\D+4/)
    const only = view.get<HTMLButtonElement>('[data-citation-only]')
    only.element.focus()
    await only.trigger('click')
    expect(view.find('[data-citation-only]').exists()).toBe(false)
    expect(document.activeElement).toBe(filter.element)
    expect(view.get('[data-citation-import-run]').text()).toBe('Import 1 entry')
    const hidden = view.get('.prks-citation-import__actions [role="status"]')
    expect(hidden.text()).toBe('')
    await view.get('[data-citation-import-entry="5"] input').setValue(false)
    await filter.setValue('three')
    expect(view.get('.prks-citation-import__actions [role="status"]').element).toBe(hidden.element)
    expect(hidden.text()).toBe('')
    await view.get('[data-citation-import-entry="3"] input').setValue(true)
    await filter.setValue('one')
    expect(view.get('.prks-citation-import__actions [role="status"]').element).toBe(hidden.element)
    expect(hidden.text()).toBe('1 selected, not shown')
    view.unmount()
  })

  it('filters the preview without changing hidden choices or including duplicates', async () => {
    const entries = [...PREVIEW.entries, entry(5, 'More', { fields: { title: 'More', author_text: 'Rae Cook', year: '1998' } })]
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, { ...PREVIEW, entries })))
    const view = mount(CitationImport, { props: { folders: [] } })
    await choose(view)
    const filter = view.get('input[type="search"]')
    await filter.setValue('o')
    expect(view.text()).toContain('1 selected, not shown')
    await view.get('[data-citation-import-all]').setValue(false)
    expect(view.get('[data-citation-import-run]').text()).toBe('Import 1 entry')
    await filter.setValue('  COOK ')
    expect(view.findAll('[data-citation-import-entry]')).toHaveLength(1)
    await view.get('[data-citation-only]').trigger('click')
    await filter.setValue('not here')
    expect(view.text()).toContain('No results found')
    await filter.trigger('keydown', { key: 'Escape' })
    const boxes = view.findAll('[data-citation-import-entry] input')
    expect(boxes.map(box => (box.element as HTMLInputElement).checked)).toEqual([false, false, false, true])
    await filter.setValue('1998')
    await choose(view, 'other.bib')
    expect((view.get('input[type="search"]').element as HTMLInputElement).value).toBe('')
  })

  describe('with entries that are probably known', () => {
    const entries = [
      entry(1, 'Known', { duplicate: { work_id: 'W-1', title: 'Known', identifier: 'doi' } }),
      entry(2, 'Likely', { probable: { work_id: 'W-2', title: 'Likely (owned)' } }),
      entry(3, 'Fresh', { unknown_codes: ['\\foo', '\\bar'] }),
      entry(4, 'Fresh', { probable_of_entry: 3 }),
      entry(5, 'Also fresh'),
    ]

    async function review() {
      vi.stubGlobal('fetch', vi.fn(async () => answer(200, { format: 'bibtex', entries, errors: [] })))
      const view = mount(CitationImport, { props: { folders: [] } })
      await choose(view)
      return view
    }
    const ticked = (view: Awaited<ReturnType<typeof review>>) => view.findAll<HTMLInputElement>('[data-citation-import-entry] input')
      .filter(box => box.element.checked).length
    const shown = (view: Awaited<ReturnType<typeof review>>) => view.findAll('[data-citation-import-entry]')
      .map(row => row.attributes('data-citation-import-entry'))

    it('counts them and leaves them unticked, but the user can tick one', async () => {
      const view = await review()
      expect(view.get('[data-citation-import-counts]').text())
        .toBe('1 already in this Library, 1 probably, 1 repeated in this file, 2 new.')
      expect(view.get('[data-citation-import-run]').text()).toBe('Import 2 entries')
      const likely = view.get('[data-citation-import-entry="2"]')
      expect(likely.text()).toContain('Probably already in this Library: Likely (owned)')
      expect(likely.get('a').attributes('href')).toBe('#/works/W-2')
      expect(view.get('[data-citation-import-entry="4"]').text()).toContain('Probably the same as entry 3.')
      await likely.get('input').setValue(true)
      expect(view.get('[data-citation-import-run]').text()).toBe('Import 3 entries')
      expect(view.get<HTMLInputElement>('[data-citation-import-all]').element.checked).toBe(true)
    })

    it('selects all new entries only', async () => {
      const view = await review()
      await view.get('[data-citation-import-all]').setValue(false)
      expect(ticked(view)).toBe(0)
      await view.get('[data-citation-import-all]').setValue(true)
      expect(ticked(view)).toBe(2)
    })

    it('shows only the new entries on request and says what is chosen outside them', async () => {
      const view = await review()
      await view.get('[data-citation-import-entry="2"] input').setValue(true)
      await view.get('[data-citation-import-only-new]').setValue(true)
      expect(shown(view)).toEqual(['3', '5'])
      expect(view.text()).toContain('1 selected, not shown')
      await view.get('[data-citation-import-only-new]').setValue(false)
      expect(shown(view)).toHaveLength(5)
    })

    it('names the LaTeX code it does not know', async () => {
      const view = await review()
      expect(view.get('[data-citation-import-unknown]').text()).toBe('1 entry holds LaTeX code that PRKS does not know.')
      expect(view.get('[data-citation-import-entry="3"] [data-citation-import-codes]').text())
        .toBe('Unknown LaTeX code, imported as written: \\foo, \\bar')
    })
  })

  it('previews a file, keeps duplicates out, and imports the chosen entries', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/works/import-preview'
      ? answer(200, PREVIEW)
      : answer(200, { created: [{ number: 3, work_id: 'W-3' }], folder: FOLDER }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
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
    const sent = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
    expect(sent).toEqual({ format: 'bibtex', text: BIB, entries: [3], ...NO_CHOICES })
    expect(keyOf(fetchMock.mock.calls[1]?.[1])).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(wrapper.find('[data-citation-import-review]').exists()).toBe(false)
    expect(wrapper.get('[data-citation-import-created] li a').attributes('href')).toBe('#/works/W-3')
    expect(wrapper.get('[data-citation-import-created] p').text()).toBe('1 file added to Uncategorized')
  })

  it('shows a refusal, keeps the review, and marks the refused duplicates', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/works/import-preview'
      ? answer(200, { ...PREVIEW, entries: [...PREVIEW.entries, entry(5, 'Five')] })
      : answer(409, {
        error: 'An entry matches a Work already in this Library.', code: 'IMPORT_DUPLICATE',
        duplicates: [{ number: 1, work_id: 'W-NEW' }, { number: 5, entry: 3 }],
      }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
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
    // A refused import created nothing; the next one is a new import.
    expect(keyOf(fetchMock.mock.calls[2]?.[1])).not.toBe(keyOf(fetchMock.mock.calls[1]?.[1]))
  })

  it('keeps every refused duplicate out until a fresh preview', async () => {
    const PLAIN = { ...PREVIEW, entries: [entry(1, 'One'), entry(2, 'Two'), entry(3, 'Three'), entry(4, 'Four')], errors: [] }
    const refusals = [[{ number: 1, work_id: 'W-1' }], [{ number: 2, work_id: 'W-2' }]]
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/works/import-preview'
      ? answer(200, PLAIN)
      : answer(409, { error: 'An entry matches a Work already in this Library.', code: 'IMPORT_DUPLICATE', duplicates: refusals.shift() ?? [] }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
    await choose(wrapper)
    const box = (n: number) => wrapper.get(`[data-citation-import-entry="${n}"] input`).element as HTMLInputElement
    for (let round = 0; round < 2; round += 1) {
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
    }
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)).entries).toEqual([2, 3, 4])
    expect([1, 2, 3, 4].map((n) => box(n).disabled)).toEqual([true, true, false, false])
    const all = wrapper.get('[data-citation-import-all]')
    await all.setValue(false)
    await all.setValue(true)
    expect([1, 2, 3, 4].map((n) => box(n).checked)).toEqual([false, false, true, true])

    await choose(wrapper)
    expect([1, 2, 3, 4].map((n) => [box(n).checked, box(n).disabled])).toEqual([[true, false], [true, false], [true, false], [true, false]])
  })

  it('refuses a file that is not UTF-8 and sends no preview', async () => {
    const fetchMock = vi.fn(async () => answer(200, PREVIEW))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
    // "@misc{a, title={Café}}" saved as Windows-1252: é is the single byte 0xE9.
    const bytes = new Uint8Array([...new TextEncoder().encode('@misc{a, title={Caf'), 0xe9, ...new TextEncoder().encode('}}\n')])
    await choose(wrapper, 'cafe.bib', bytes)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(wrapper.get('[data-citation-import-error]').text()).toBe(
      'cafe.bib is not UTF-8 text. Save it as UTF-8 and choose it again. Nothing was imported.')
    expect(wrapper.find('[data-citation-import-review]').exists()).toBe(false)
  })

  it('repaints a local file error when the language changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, PREVIEW)))
    window.prksI18n!.setPreference('en-XA')
    try {
      const wrapper = mount(CitationImport, { props: { folders: [] } })
      await choose(wrapper, 'cafe.bib', new Uint8Array([0x40, 0xe9]))
      expect(wrapper.get('[data-citation-import-error]').text()).toContain('⟦')
      window.prksI18n!.setPreference('en')
      await flushPromises()
      expect(wrapper.get('[data-citation-import-error]').text()).toBe(
        'cafe.bib is not UTF-8 text. Save it as UTF-8 and choose it again. Nothing was imported.')
      wrapper.unmount()
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  it('words a refusal without a PRKS explanation in its own catalog message', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/works/import-preview' ? answer(200, PREVIEW) : new Response('<html>Too large</html>', { status: 413 })))
    const wrapper = mount(CitationImport, { props: { folders: [] } })
    await choose(wrapper)
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    window.prksI18n!.setPreference('en-XA')
    try {
      await flushPromises()
      expect(wrapper.get('[data-citation-import-error]').text()).toContain('⟦')
    } finally {
      window.prksI18n!.setPreference('en')
    }
    wrapper.unmount()
  })

  it('keeps an unconfirmed import unconfirmed when a retry is refused without a PRKS explanation', async () => {
    const replies = [
      () => { throw new TypeError('offline') },
      () => new Response('<html>Forbidden</html>', { status: 403 }),
      () => answer(200, { created: [{ number: 1, work_id: 'W-1' }], folder: FOLDER }),
    ]
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === '/api/works/import-preview' ? answer(200, PREVIEW) : replies.shift()!())
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
    await choose(wrapper)
    const unconfirmed = 'PRKS did not confirm the import. Try again: PRKS imports these entries only once.'
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-citation-import-error]').text()).toBe(unconfirmed)
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-citation-import-error]').text()).toBe(unconfirmed)
    expect(wrapper.get('[data-citation-import-run]').text()).toBe('Try the import again')
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    const keys = fetchMock.mock.calls.slice(1).map((call) => keyOf(call[1]))
    expect(new Set(keys).size).toBe(1)
    expect(wrapper.findAll('[data-citation-import-created] li').map((li) => li.text())).toEqual(['One'])
    wrapper.unmount()
  })

  it('retries an import PRKS did not confirm with the same key and choice', async () => {
    for (const reply of [() => { throw new TypeError('offline') }, () => answer(502, {}), () => answer(200, { created: 'x' })]) {
      let lost = true
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url === '/api/works/import-preview') return answer(200, PREVIEW)
        if (lost) return reply()
        return answer(200, { created: [{ number: 1, work_id: 'W-1' }, { number: 3, work_id: 'W-3' }], folder: FOLDER })
      })
      vi.stubGlobal('fetch', fetchMock)
      const wrapper = mount(CitationImport, { props: { folders: [] } })
      await choose(wrapper)
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-citation-import-error]').text()).toBe(
        'PRKS did not confirm the import. Try again: PRKS imports these entries only once.')
      const review = wrapper.get('[data-citation-import-review]')
      const box = (n: number) => review.get(`[data-citation-import-entry="${n}"] input`).element as HTMLInputElement
      expect([1, 3].map((n) => [box(n).checked, box(n).disabled])).toEqual([[true, true], [true, true]])
      expect(review.get('[data-citation-import-run]').text()).toBe('Try the import again')
      expect(wrapper.get('[data-citation-import-choose]').attributes('disabled')).toBeDefined()

      lost = false
      await review.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      const [first, retry] = [1, 2].map((n) => JSON.parse(String(fetchMock.mock.calls[n]?.[1]?.body)))
      expect(retry).toEqual(first)
      expect(retry.entries).toEqual([1, 3])
      expect(wrapper.find('[data-citation-import-review]').exists()).toBe(false)
      expect(wrapper.findAll('[data-citation-import-created] li').map((li) => li.text())).toEqual(['One', 'Three'])
      wrapper.unmount()
    }
  })

  it('keeps the unconfirmed key when a retry is refused before PRKS reads the key', async () => {
    const replies = [
      () => { throw new TypeError('offline') },
      () => answer(403, { error: 'You may not edit this Library.', code: 'forbidden' }),
      () => answer(200, { created: [{ number: 1, work_id: 'W-1' }, { number: 3, work_id: 'W-3' }], folder: FOLDER }),
    ]
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/works/import-preview') return answer(200, PREVIEW)
      return replies.shift()!()
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
    await choose(wrapper)
    for (let n = 0; n < 3; n += 1) {
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      if (n === 1) {
        expect(wrapper.get('[data-citation-import-error]').text()).toBe('You may not edit this Library.')
        expect(wrapper.get('[data-citation-import-run]').text()).toBe('Try the import again')
      }
    }
    const sent = [1, 2, 3].map((n) => JSON.parse(String(fetchMock.mock.calls[n]?.[1]?.body)))
    expect(sent[1]).toEqual(sent[0])
    expect(sent[2]).toEqual(sent[0])
    expect(wrapper.findAll('[data-citation-import-created] li')).toHaveLength(2)
  })

  it('makes a new import after Discard of an unconfirmed one', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/works/import-preview') return answer(200, PREVIEW)
      throw new TypeError('offline')
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(CitationImport, { props: { folders: [] } })
    await choose(wrapper)
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-citation-import-discard]').trigger('click')
    await choose(wrapper)
    expect(wrapper.get('[data-citation-import-run]').text()).toBe('Import 2 entries')
    await wrapper.get('[data-citation-import-run]').trigger('click')
    await flushPromises()
    expect(keyOf(fetchMock.mock.calls[3]?.[1])).not.toBe(keyOf(fetchMock.mock.calls[1]?.[1]))
  })

  it('marks the offline caches changed for every import sent, even a refused or lost one', async () => {
    const marks = vi.fn()
    vi.stubGlobal('prksMarkProcessingImportChanged', marks)
    const replies = [
      () => answer(200, { created: [{ number: 1, work_id: 'W-1' }], folder: FOLDER }),
      () => answer(409, { error: 'Refused.', code: 'IMPORT_DUPLICATE' }),
      () => { throw new TypeError('offline') },
    ]
    for (const reply of replies) {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/works/import-preview' ? answer(200, PREVIEW) : reply()))
      const wrapper = mount(CitationImport, { props: { folders: [] } })
      await choose(wrapper)
      expect(marks).toHaveBeenCalledTimes(replies.indexOf(reply))
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      wrapper.unmount()
    }
    expect(marks).toHaveBeenCalledTimes(3)
  })

  it('names a duplicate entry in plain digits, as the failure lines do', async () => {
    const original = window.prksI18n
    const runtime = createI18nRuntime({
      catalogs: { en: bundledCatalogs().en! },
      locales: [{ code: 'en', nativeName: 'English', dir: 'ltr' }],
      storage: null,
      languages: () => ['ar-EG'],
    })
    window.prksI18n = runtime
    installLocaleReactivity(runtime)
    try {
      const preview = { format: 'bibtex', entries: [entry(12, 'Twelve'), entry(13, 'Again', { duplicate_of_entry: 12 })], errors: [] }
      vi.stubGlobal('fetch', vi.fn(async () => answer(200, preview)))
      const wrapper = mount(CitationImport, { props: { folders: [] } })
      await choose(wrapper)
      expect(wrapper.get('[data-citation-import-entry="13"] [data-citation-import-duplicate]').text()).toContain('12')
      wrapper.unmount()
    } finally {
      window.prksI18n = original
    }
  })

  it('keeps the file extensions unchanged in a translated button', async () => {
    window.prksI18n!.setPreference('en-XA')
    try {
      const wrapper = mount(CitationImport, { props: { folders: [] } })
      const label = wrapper.get('[data-citation-import-choose]').text()
      expect(label).toContain('⟦')
      expect(label).toContain('.bib')
      expect(label).toContain('.ris')
      wrapper.unmount()
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  describe('what all files of an import get', () => {
    const tag = (name: string, tag_id: string | null = null, keyword = name, similar: string | null = null) => ({ name, tag_id, keyword, similar })
    const author = (name: string, standing: string, person: string | null = null) => ({ name, standing, person, person_id: standing === 'known' ? 'P-1' : null })
    const SHELF = {
      format: 'bibtex', errors: [],
      entries: [
        entry(1, 'Ports', {
          skipped: ['keywords', 'month'], keyword_fields: ['keywords'], tags: [tag('Ports', 'T-1', 'port'), tag('customs')],
          authors: [author('Ana Zec', 'known', 'Ana Zec'), author('Iva Kos', 'several'), author('M. Kovac', 'similar', 'Marija Kovač'), author('Author New', 'new')],
        }),
        entry(2, 'Salt', { skipped: ['keywords'], keyword_fields: ['keywords'], tags: [tag('customs'), tag('atheism', null, 'atheism', 'theism')] }),
      ],
    }
    const FOLDERS = [{ value: 'F-1', label: 'Lectures and talks' }, { value: 'F-2', label: 'Coast' }]
    const sent = (mock: ReturnType<typeof vi.fn>) => JSON.parse(String((mock.mock.calls.at(-1)?.[1] as RequestInit).body))
    async function review(preview: unknown = SHELF, folder = FOLDER) {
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => (url === '/api/works/import-preview'
        ? answer(200, preview)
        : answer(200, { created: [{ number: 1, work_id: 'W-1' }, { number: 2, work_id: 'W-2' }], folder })))
      vi.stubGlobal('fetch', fetchMock)
      const wrapper = mount(CitationImport, { props: { folders: FOLDERS, recentFolder: 'F-1' } })
      await choose(wrapper)
      return { wrapper, fetchMock }
    }
    const gets = (wrapper: ReturnType<typeof mount>) => wrapper.findAll('[data-citation-import-gets]').map(line => line.text())

    it('says it on each entry, and only what is on', async () => {
      const { wrapper, fetchMock } = await review()
      expect(gets(wrapper)).toEqual([
        'Tags: Ports (for “port”), customs · Links Ana Zec · Stays text: Iva Kos (several people), M. Kovac (similar to Marija Kovač), Author New (not in People)',
        'Tags: customs, atheism (new, similar to “theism”)',
      ])
      expect(wrapper.get('.citation-choices').text()).toContain('(2 new tags)')
      const skipped = () => wrapper.findAll('.prks-citation-import__skipped').map(line => line.text())
      expect(skipped()).toEqual(['Not imported: month'])
      await wrapper.get('[data-citation-import-tags]').setValue(false)
      await wrapper.get('[data-citation-import-people]').setValue(false)
      expect(gets(wrapper)).toEqual([])
      expect(skipped()).toEqual(['Not imported: keywords, month', 'Not imported: keywords'])
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      expect(sent(fetchMock)).toMatchObject(NO_CHOICES)
    })

    it('files everything in the last folder again, and links to it and to the new files', async () => {
      const { wrapper, fetchMock } = await review(SHELF, { id: 'F-1', title: 'Lectures and talks' })
      await wrapper.get('.processing-recent-folder').trigger('click')
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      expect(sent(fetchMock)).toMatchObject({ entries: [1, 2], folder_id: 'F-1', new_folder: '', keywords_as_tags: true, link_authors: true })
      expect(wrapper.get('[data-citation-import-created] p').text()).toBe('2 files added to Lectures and talks')
      expect(wrapper.get('[data-citation-import-folder]').attributes('href')).toBe('#/folders/F-1')
      expect(wrapper.findAll('[data-citation-import-created] li').map(li => li.text())).toEqual(['Ports', 'Salt'])
      expect(wrapper.emitted('filed')).toEqual([[{ id: 'F-1', title: 'Lectures and talks' }]])
    })

    it('makes a new folder only with its button, and only for a name that is free', async () => {
      const { wrapper, fetchMock } = await review()
      await wrapper.get('[data-field="target_folder_id"]').trigger('click')
      const search = wrapper.get('[data-processing-folder-query]')
      for (const taken of ['coast', 'Uncategorized', '  ']) {
        await search.setValue(taken)
        expect(wrapper.find('[data-processing-folder-create]').exists()).toBe(false)
      }
      await search.setValue('Harbours')
      await search.trigger('keydown', { key: 'Enter' })
      expect(wrapper.get('[data-field="target_folder_id"]').text()).toBe('Uncategorized')
      await wrapper.get('[data-processing-folder-create]').trigger('click')
      expect(wrapper.get('[data-field="target_folder_id"]').text()).toContain('Harbours')
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      expect(sent(fetchMock)).toMatchObject({ folder_id: '', new_folder: 'Harbours' })
    })

    it('does not make tags of hundreds of keywords unasked', async () => {
      const many = Array.from({ length: 31 }, (_v, n) => tag(`word ${n}`))
      const { wrapper } = await review({ ...SHELF, entries: [entry(1, 'Export', { tags: many, skipped: ['keywords'], keyword_fields: ['keywords'] })] })
      expect((wrapper.get('[data-citation-import-tags]').element as HTMLInputElement).checked).toBe(false)
      expect(wrapper.get('.citation-choices').text()).toContain('(31 new tags)')
      expect(wrapper.find('[data-citation-import-people]').exists()).toBe(false)
    })

    it('sends the same choices again after a lost answer', async () => {
      const { wrapper, fetchMock } = await review()
      fetchMock.mockRejectedValueOnce(new TypeError('offline'))
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      const first = sent(fetchMock)
      expect((wrapper.get('[data-citation-import-tags]').element as HTMLInputElement).disabled).toBe(true)
      await wrapper.get('[data-citation-import-run]').trigger('click')
      await flushPromises()
      expect(sent(fetchMock)).toEqual(first)
    })
  })
})
