import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WorkMetadataEditor from './WorkMetadataEditor.vue'
import { blankWorkMetaDraft, workMetaGroupFields } from './metadata-draft'
import type { WorkMetadataChrome, WorkMetadataGroupChrome } from './metadata-session'

afterEach(() => {
  vi.unstubAllGlobals()
})

function group(fields: readonly string[], disabled: readonly string[] = []): WorkMetadataGroupChrome {
  return {
    status: '', saveDisabled: true, conflicts: [],
    fields: Object.fromEntries(fields.map((field) => [field, { disabled: disabled.includes(field), title: '' }])),
  }
}

describe('WorkMetadataEditor lookup', () => {
  it('copies the chosen fields into the draft as the form shows them, and saves nothing', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url === '/api/works/lookup' ? {
      kind: 'doi',
      service: { name: 'Crossref', host: 'api.crossref.org' },
      fields: { title: 'Found title', doc_type: 'article', journal: 'Nature Physics', published_date: '2009-01-02', isbn: '9783540223290' },
    } : { styles: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const draft = { ...blankWorkMetaDraft(), title: 'Typed title', doc_type: 'article', doi: '10.1038/nphys1170' }
    const chrome: WorkMetadataChrome = {
      fieldError: null,
      groups: {
        identity: group(['title', 'doc_type']),
        status: group(['status']),
        // A field the editor holds off (a conflict, a pending save) is not offered.
        bib: group(workMetaGroupFields('bib', 'pdf'), ['isbn']),
      },
    }
    const wrapper = mount(WorkMetadataEditor, { props: { workId: 'W-1', sourceKind: 'pdf', draft, chrome } })
    await wrapper.get('[data-metadata-lookup-run="doi"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-metadata-lookup-field]').map((row) => row.attributes('data-metadata-lookup-field')))
      .toEqual(['title', 'published_date', 'journal'])
    await wrapper.get('[data-metadata-lookup-apply]').trigger('click')
    expect(wrapper.emitted('updateField')).toEqual([['published_date', '02/01/2009'], ['journal', 'Nature Physics']])
    const writes = fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')
    expect(writes.map(([url]) => url)).toEqual(['/api/works/lookup'])
  })
})
