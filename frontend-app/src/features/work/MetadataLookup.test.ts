import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseLookupResult } from '../../api/metadata-lookup'
import MetadataLookup from './MetadataLookup.vue'
import { lookupRows } from './metadata-lookup'

afterEach(() => {
  vi.unstubAllGlobals()
})

const FOUND = {
  kind: 'doi',
  service: { name: 'Crossref', host: 'api.crossref.org' },
  fields: {
    title: 'Measured measurement', doc_type: 'article', author_text: 'Aspelmeyer, Markus',
    journal: 'Nature Physics', year: '2009', published_date: '2009-01-02', volume: '5',
  },
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('lookupRows', () => {
  it('lists what differs, in review order, and preselects only empty fields', () => {
    const rows = lookupRows(parseLookupResult(FOUND).fields,
      { title: 'Measured measurement', author_text: '', journal: 'Nat. Phys.', published_date: '02/01/2009' },
      ['title', 'author_text', 'journal', 'published_date', 'year'])
    expect(rows).toEqual([
      { field: 'author_text', label: 'Author (text)', found: 'Aspelmeyer, Markus', current: '', preselected: true },
      { field: 'year', label: 'Year', found: '2009', current: '', preselected: true },
      { field: 'journal', label: 'Journal', found: 'Nature Physics', current: 'Nat. Phys.', preselected: false },
    ])
  })

  it('shows a found date as the form does', () => {
    expect(lookupRows(parseLookupResult(FOUND).fields, {}, ['published_date'])[0]?.found).toBe('02/01/2009')
  })

  it('refuses an answer that is not a lookup result', () => {
    for (const bad of [null, {}, { ...FOUND, kind: 'url' }, { ...FOUND, fields: { title: 'T' } },
      { ...FOUND, fields: { ...FOUND.fields, year: 2009 } }]) {
      expect(() => parseLookupResult(bad)).toThrow()
    }
  })
})

describe('MetadataLookup', () => {
  function mountLookup(current: Record<string, string> = {}) {
    return mount(MetadataLookup, {
      props: { kind: 'doi', value: '10.1038/nphys1170', current, accepts: ['title', 'author_text', 'journal', 'year'], idPrefix: 't' },
    })
  }

  it('sends one request on a click and changes nothing until Copy', async () => {
    const fetchMock = vi.fn(async () => answer(200, FOUND))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountLookup({ journal: 'Nat. Phys.' })
    expect(fetchMock).not.toHaveBeenCalled()
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/works/lookup')
    expect(JSON.parse(String(init.body))).toEqual({ kind: 'doi', value: '10.1038/nphys1170' })
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(wrapper.findAll('[data-metadata-lookup-field]').map((row) => row.attributes('data-metadata-lookup-field')))
      .toEqual(['title', 'author_text', 'year', 'journal'])
    const journal = wrapper.get('[data-metadata-lookup-field="journal"] input')
    expect((journal.element as HTMLInputElement).checked).toBe(false)
    await wrapper.get('[data-metadata-lookup-field="title"] input').setValue(false)
    await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[{ author_text: 'Aspelmeyer, Markus', year: '2009' }]])
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(false)
  })

  it('discards the review without applying', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
    const wrapper = mountLookup()
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-metadata-lookup-discard]').trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(false)
  })

  it('drops an answer, or a review, once the identifier changes', async () => {
    let release: (response: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    const wrapper = mountLookup()
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await wrapper.setProps({ value: '10.1000/other' })
    release(answer(200, FOUND))
    await flushPromises()
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(false)
    expect(wrapper.find('[data-metadata-lookup-error]').exists()).toBe(false)
    expect(wrapper.get('[data-metadata-lookup-run]').attributes('disabled')).toBeUndefined()

    vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(true)
    await wrapper.setProps({ value: '10.1000/third' })
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(false)
    expect(wrapper.emitted('apply')).toBeUndefined()
  })

  it('shows a field typed in after the answer and no longer chooses it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
    const wrapper = mountLookup({ title: '' })
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    const title = () => wrapper.get('[data-metadata-lookup-field="title"]')
    expect((title().get('input').element as HTMLInputElement).checked).toBe(true)
    await wrapper.setProps({ current: { title: 'Typed meanwhile' } })
    expect(title().text()).toContain('Now: Typed meanwhile')
    expect((title().get('input').element as HTMLInputElement).checked).toBe(false)
    await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
    expect(wrapper.emitted('apply')?.[0]?.[0]).not.toHaveProperty('title')
  })

  it('shows the server refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(404, { error: 'Crossref has no record of this DOI.', code: 'LOOKUP_NOT_FOUND' })))
    const wrapper = mountLookup()
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-metadata-lookup-error]').text()).toBe('Crossref has no record of this DOI.')
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(false)
  })
})
