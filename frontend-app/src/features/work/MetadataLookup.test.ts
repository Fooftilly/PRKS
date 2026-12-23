import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseLookupResult, type LookupField } from '../../api/metadata-lookup'
import MetadataLookup from './MetadataLookup.vue'
import { lookupDateConflict, lookupRows } from './metadata-lookup'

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

  const DATED = { title: 'T', doc_type: 'article', year: '2020', published_date: '2020-05-07' }
  const preselected = (rows: ReturnType<typeof lookupRows>) => rows.filter((row) => row.preselected).map((row) => row.field)

  it('does not preselect a found date that disagrees with a kept Year', () => {
    const rows = lookupRows(DATED, { year: '2021', published_date: '' }, ['year', 'published_date'])
    expect(rows.map((row) => row.field)).toEqual(['year', 'published_date'])
    expect(preselected(rows)).toEqual([])
    expect(preselected(lookupRows(DATED, { year: '2021', published_date: '' }, ['published_date']))).toEqual([])
  })

  it('does not preselect a found Year that disagrees with a kept date', () => {
    const rows = lookupRows(DATED, { year: '', published_date: '07/05/2021' }, ['year', 'published_date'])
    expect(preselected(rows)).toEqual([])
    expect(preselected(lookupRows(DATED, { year: '', published_date: '07/05/2021' }, ['year']))).toEqual([])
  })

  it('preselects a date that agrees with the kept Year', () => {
    expect(preselected(lookupRows(DATED, { year: '2020', published_date: '' }, ['year', 'published_date']))).toEqual(['published_date'])
    expect(preselected(lookupRows(DATED, { year: '2020-05', published_date: '' }, ['published_date']))).toEqual(['published_date'])
    expect(preselected(lookupRows(DATED, { year: '2020-06', published_date: '' }, ['published_date']))).toEqual([])
    expect(preselected(lookupRows(DATED, { year: '', published_date: '' }, ['year', 'published_date']))).toEqual(['year', 'published_date'])
  })

  it('reads every Year form the citation model reads, era included', () => {
    const DATE_ONLY = { title: 'T', doc_type: 'article', published_date: '2020-05-07' }
    const both: LookupField[] = ['published_date']
    const guard = (year: string) => {
      const current = { year, published_date: '' }
      const rows = lookupRows(DATE_ONLY, current, both)
      return { preselected: preselected(rows), conflict: lookupDateConflict(rows, new Set(['published_date']), current) }
    }
    for (const year of ['2021-5-7', '2020-5-8', '2020 BCE', '2020 bc', '950', '0950', '399 BCE', '2021 CE']) {
      expect(guard(year), year).toEqual({ preselected: [], conflict: { year, published_date: '07/05/2020' } })
    }
    for (const year of ['2020-5-7', '2020 CE', '2020 AD', '2020', '2020-05', '2019-20', '2020-5', '19th century']) {
      expect(guard(year), year).toEqual({ preselected: ['published_date'], conflict: null })
    }
    const early = { title: 'T', doc_type: 'article', published_date: '0950-03-01' }
    expect(preselected(lookupRows(early, { year: '950', published_date: '' }, both))).toEqual(['published_date'])
    expect(preselected(lookupRows(early, { year: '950 BCE', published_date: '' }, both))).toEqual([])
  })

  it('reads a Year range with the citation rules for an abbreviated end', () => {
    const DATE_ONLY = { title: 'T', doc_type: 'article', published_date: '2020-05-07' }
    const guard = (year: string) => {
      const current = { year, published_date: '' }
      const rows = lookupRows(DATE_ONLY, current, ['published_date'])
      return { preselected: preselected(rows), conflict: lookupDateConflict(rows, new Set(['published_date']), current) }
    }
    for (const year of ['1914/1918', '1998-99', '2021-22', '2010 - 2019', '2021–2025', '1999-00']) {
      expect(guard(year), year).toEqual({ preselected: [], conflict: { year, published_date: '07/05/2020' } })
    }
    for (const year of ['2019-20', '2019–2020', '2020/2021', '2018-2', '2015-25']) {
      expect(guard(year), year).toEqual({ preselected: ['published_date'], conflict: null })
    }
    // A padded month is May 2020, not the range 2020 to 2105.
    expect(guard('2020-05').conflict).toBeNull()
    expect(guard('2020-06').conflict).toEqual({ year: '2020-06', published_date: '07/05/2020' })
    // An end that is not after the start is no range, so nothing is read.
    expect(guard('2021-2021').conflict).toBeNull()
  })

  it('names the Year and date a choice would leave disagreeing', () => {
    const current = { year: '2021', published_date: '' }
    const rows = lookupRows(DATED, current, ['year', 'published_date'])
    expect(lookupDateConflict(rows, new Set(['published_date']), current)).toEqual({ year: '2021', published_date: '07/05/2020' })
    expect(lookupDateConflict(rows, new Set(['year', 'published_date']), current)).toBeNull()
    expect(lookupDateConflict(rows, new Set(['year']), current)).toBeNull()
    expect(lookupDateConflict(rows, new Set(), current)).toBeNull()
    const kept = { year: '', published_date: '07/05/2021' }
    expect(lookupDateConflict(lookupRows(DATED, kept, ['year']), new Set(['year']), kept)).toEqual({ year: '2020', published_date: '07/05/2021' })
  })

  it('refuses an answer that is not a lookup result', () => {
    for (const bad of [null, {}, { ...FOUND, kind: 'url' }, { ...FOUND, fields: { title: 'T' } },
      { ...FOUND, fields: { ...FOUND.fields, year: 2009 } }]) {
      expect(() => parseLookupResult(bad)).toThrow()
    }
  })
})

describe('MetadataLookup', () => {
  function mountLookup(current: Record<string, string> = {}, accepts: LookupField[] = ['title', 'author_text', 'journal', 'year']) {
    return mount(MetadataLookup, {
      props: { kind: 'doi', value: '10.1038/nphys1170', current, accepts, idPrefix: 't' },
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
    const label = wrapper.get('[data-metadata-lookup-field="journal"] label')
    const named = journal.attributes('aria-labelledby')!.split(' ').map(id => label.get('#' + id).text())
    expect(named).toEqual(['Journal', 'Nature Physics'])
    const description = label.get('#' + journal.attributes('aria-describedby'))
    expect(description.text()).toContain('Nat. Phys.')
    await wrapper.get('[data-metadata-lookup-field="title"] input').setValue(false)
    await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[{ author_text: 'Aspelmeyer, Markus', year: '2009' }]])
    expect(wrapper.find('[data-metadata-lookup-review]').exists()).toBe(false)
  })

  it('tells an unreadable answer from a lost connection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, {})))
    const wrapper = mountLookup({})
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-metadata-lookup-error]').text()).toBe('PRKS answered in a form this page cannot read.')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-metadata-lookup-error]').text()).not.toBe('PRKS answered in a form this page cannot read.')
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

  it('warns and holds Copy while the choice leaves Year and date disagreeing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
    const wrapper = mountLookup({ year: '2010', published_date: '' }, ['year', 'published_date'])
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    const apply = () => wrapper.get('[data-metadata-lookup-apply]')
    expect(wrapper.find('[data-metadata-lookup-conflict]').exists()).toBe(false)
    await wrapper.get('[data-metadata-lookup-field="published_date"] input').setValue(true)
    expect(wrapper.get('[data-metadata-lookup-conflict]').text()).toContain('Year 2010 and Published Date 02/01/2009')
    expect(apply().attributes('disabled')).toBeDefined()
    await apply().trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    await wrapper.get('[data-metadata-lookup-field="year"] input').setValue(true)
    expect(wrapper.find('[data-metadata-lookup-conflict]').exists()).toBe(false)
    await apply().trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[{ year: '2009', published_date: '02/01/2009' }]])
  })

  it('holds Copy for a found Year against a locked date', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
    const wrapper = mountLookup({ year: '', published_date: '01/01/2010' }, ['year'])
    await wrapper.get('[data-metadata-lookup-run]').trigger('click')
    await flushPromises()
    const year = wrapper.get('[data-metadata-lookup-field="year"] input')
    expect((year.element as HTMLInputElement).checked).toBe(false)
    await year.setValue(true)
    expect(wrapper.get('[data-metadata-lookup-conflict]').text()).toContain('Year 2009 and Published Date 01/01/2010')
    expect(wrapper.get('[data-metadata-lookup-apply]').attributes('disabled')).toBeDefined()
  })

  it('holds Copy for a found date against an unpadded or era Year', async () => {
    for (const year of ['2009-1-3', '2009 BCE', '209']) {
      vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
      const wrapper = mountLookup({ year, published_date: '' }, ['published_date'])
      await wrapper.get('[data-metadata-lookup-run]').trigger('click')
      await flushPromises()
      const date = wrapper.get('[data-metadata-lookup-field="published_date"] input')
      expect((date.element as HTMLInputElement).checked, year).toBe(false)
      await date.setValue(true)
      expect(wrapper.get('[data-metadata-lookup-conflict]').text()).toContain(`Year ${year} and Published Date 02/01/2009`)
      expect(wrapper.get('[data-metadata-lookup-apply]').attributes('disabled')).toBeDefined()
      wrapper.unmount()
    }
  })

  it('holds Copy for a found date outside a Year range, and copies one inside it', async () => {
    for (const [year, inside] of [['1914/1918', false], ['2007-8', false], ['2008-9', true], ['2009/2010', true]] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => answer(200, FOUND)))
      const wrapper = mountLookup({ year, published_date: '' }, ['published_date'])
      await wrapper.get('[data-metadata-lookup-run]').trigger('click')
      await flushPromises()
      const date = wrapper.get('[data-metadata-lookup-field="published_date"] input')
      expect((date.element as HTMLInputElement).checked, year).toBe(inside)
      await date.setValue(true)
      expect(wrapper.find('[data-metadata-lookup-conflict]').exists(), year).toBe(!inside)
      await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
      expect(wrapper.emitted('apply'), year).toEqual(inside ? [[{ published_date: '02/01/2009' }]] : undefined)
      wrapper.unmount()
    }
  })
})
