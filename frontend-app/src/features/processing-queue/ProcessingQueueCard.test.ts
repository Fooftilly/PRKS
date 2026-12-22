import '../../../../frontend/js/research-links.js'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { processingItemRow } from '../../api/processing-items.fixtures'
import { formatters } from '../../i18n'
import ProcessingQueueCard from './ProcessingQueueCard.vue'

afterEach(() => {
  vi.unstubAllGlobals()
})

const FOUND = {
  kind: 'doi',
  service: { name: 'Crossref', host: 'api.crossref.org' },
  fields: { title: 'Measured measurement', doc_type: 'article', author_text: 'Aspelmeyer, Markus', journal: 'Nature Physics', year: '2009' },
}

describe('ProcessingQueueCard lookup', () => {
  it('filters folders without changing the selection until a match is picked', async () => {
    const wrapper = mount(ProcessingQueueCard, {
      props: {
        item: processingItemRow({ id: 'a' }),
        folders: Array.from({ length: 8 }, (_, n) => ({ value: String(n), label: 'Folder ' + n })),
        docTypes: [{ value: 'book', label: 'Book' }],
        selected: false, busy: false, importing: false, error: '',
      },
    })
    await wrapper.get('[data-quick-type="book"]').trigger('click')
    await wrapper.get('[data-field="target_folder_id"]').trigger('click')
    await wrapper.get('[data-processing-folder-query]').setValue('FOLDER 5')
    expect(wrapper.emitted('folderPicked')).toBeUndefined()
    await wrapper.get('[data-folder-option]').trigger('mousedown')
    expect(wrapper.emitted('folderPicked')).toEqual([['5']])
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({ doc_type: 'book', target_folder_id: '5' })
  })

  it('copies only the fields the card shows into the draft, and Save draft sends them', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(FOUND), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })))
    const wrapper = mount(ProcessingQueueCard, {
      props: {
        item: processingItemRow({ id: 'a' }), folders: [], docTypes: [{ value: 'article', label: 'Article' }],
        selected: false, busy: false, importing: false, error: '',
      },
    })
    await wrapper.get('[data-field="doi"]').setValue('10.1038/nphys1170')
    await wrapper.get('[data-metadata-lookup-run="doi"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-metadata-lookup-field]').map((row) => row.attributes('data-metadata-lookup-field')))
      .toEqual(['title', 'author_text', 'doc_type', 'year'])
    expect((wrapper.get('[data-field="title"]').element as HTMLInputElement).value).toBe('paper')
    await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
    // The draft title was not empty, so it was not chosen.
    expect((wrapper.get('[data-field="title"]').element as HTMLInputElement).value).toBe('paper')
    expect((wrapper.get('[data-field="author_text"]').element as HTMLInputElement).value).toBe('Aspelmeyer, Markus')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({
      title: 'paper', author_text: 'Aspelmeyer, Markus', doc_type: 'article', year: '2009', doi: '10.1038/nphys1170',
    })
  })

  it('copies nothing once an import of the card is sent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(FOUND), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })))
    const props = {
      item: processingItemRow({ id: 'a', draft: { ...processingItemRow().draft!, doi: '10.1038/nphys1170' } }),
      folders: [], docTypes: [], selected: false, busy: false, importing: false, error: '',
    }
    const wrapper = mount(ProcessingQueueCard, { props })
    await wrapper.get('[data-metadata-lookup-run="doi"]').trigger('click')
    await flushPromises()
    await wrapper.setProps({ importing: true })
    // The import takes the saved draft; a copy now would be lost with the card.
    expect(wrapper.get('[data-metadata-lookup-apply]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-metadata-lookup-field="author_text"] input').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
    expect((wrapper.get('[data-field="author_text"]').element as HTMLInputElement).value).toBe('')
  })
})

describe('ProcessingQueueCard upload date', () => {
  it('shows the calendar day of the upload in the device time zone', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    try {
      const wrapper = mount(ProcessingQueueCard, {
        props: {
          item: processingItemRow({ id: 'a', created_at: '2026-12-06 00:30:00' }), folders: [], docTypes: [],
          selected: false, busy: false, importing: false, error: '',
        },
      })
      expect(wrapper.get('.prks-processing-card__meta').text()).toContain(formatters().date(new Date(2026, 11, 5, 12)))
      expect(wrapper.get('.prks-processing-card__meta').text()).not.toContain('2026-12-06')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
