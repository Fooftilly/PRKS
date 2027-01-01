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
        selected: false, active: true, error: '',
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
        selected: false, active: true, error: '',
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
      folders: [], docTypes: [], selected: false, active: true, error: '',
    }
    const wrapper = mount(ProcessingQueueCard, { props })
    await wrapper.get('[data-metadata-lookup-run="doi"]').trigger('click')
    await flushPromises()
    await wrapper.setProps({ action: 'import' })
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
          selected: false, active: true, error: '',
        },
      })
      expect(wrapper.get('.prks-processing-card__meta').text()).toContain(formatters().date(new Date(2026, 11, 5, 12)))
      expect(wrapper.get('.prks-processing-card__meta').text()).not.toContain('2026-12-06')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('ProcessingQueueCard title', () => {
  it('shows the title that an import without one gives the Work', async () => {
    const wrapper = mount(ProcessingQueueCard, {
      props: { item: processingItemRow({ id: 'a', original_filename: 'sample-paper.pdf', draft: { ...processingItemRow().draft!, title: '' } }), folders: [], docTypes: [], selected: false, active: true, error: '' },
    })
    const title = wrapper.get<HTMLInputElement>('[data-field="title"]')
    const hint = 'Without a title, the import uses the file name: “sample-paper”.'
    expect(title.element.value).toBe('')
    expect(title.attributes('placeholder')).toBe('sample-paper')
    expect(wrapper.get(`#${title.attributes('aria-describedby')}`).text()).toBe(hint)
    await title.setValue('  ')
    expect(wrapper.text()).toContain(hint)
    await title.setValue('Tide')
    expect(wrapper.text()).not.toContain(hint)
  })
})

describe('ProcessingQueueCard beside its PDF', () => {
  const PDF = { state: 'read' as const, page_count: 12, title: 'Harbour records', author_text: 'Ana Marin', year: '1998', doi: '', isbn: '', publisher: '', first_line: '', has_text: true }
  const blank = processingItemRow({ id: 'a', revision: 0, draft: { ...processingItemRow().draft!, title: '' } })
  const filled = { ...blank, pdf: PDF, draft: { ...blank.draft!, title: PDF.title, author_text: PDF.author_text, year: PDF.year } }
  const props = { folders: [], docTypes: [], selected: null, active: true, error: '' }
  type Use = { label: string, take: (text: string) => void }

  function viewer() {
    const uses: Use[][] = []
    vi.stubGlobal('prksMountPdfPreview', vi.fn(async (_host: unknown, _src: string, _name: string, options: { selectionUses: Use[] }) => {
      uses.push(options.selectionUses)
      return { destroy: vi.fn() }
    }))
    return uses
  }
  const value = (view: ReturnType<typeof mount>, field: string) => view.get<HTMLInputElement>(`[data-field="${field}"]`).element.value

  it('fills the fields nobody typed in, and says where the text is from', async () => {
    viewer()
    const view = mount(ProcessingQueueCard, { props: { ...props, item: blank } })
    const author = view.get('[data-field="author_text"]')
    await author.setValue('Typed')
    await view.get('[data-field="year"]').setValue('1')
    await view.get('[data-field="year"]').setValue('')
    await view.setProps({ item: filled })
    expect(['title', 'author_text', 'year'].map(field => value(view, field))).toEqual(['Harbour records', 'Typed', ''])
    const help = (field: string) => document.createRange().createContextualFragment(view.get(`.prks-field:has([data-field="${field}"])`).html()).textContent
    expect(help('title')).toContain('Taken from the PDF. Check it.')
    expect(help('author_text')).not.toContain('Taken from the PDF')
    expect(view.get('.prks-processing-card__meta').text()).toContain('12 pages')
    await view.get('[data-field="title"]').setValue('Mine')
    expect(help('title')).not.toContain('Taken from the PDF')
  })

  it('names an e-book as such, fills its ISBN, and says when it is protected or has no cover', async () => {
    const book = { ...blank, media_format: 'epub' as const, original_filename: 'letters.epub' }
    const view = mount(ProcessingQueueCard, { props: { ...props, item: book, beside: true } })
    const facts = { ...PDF, isbn: '9780306406157', page_count: null }
    await view.setProps({ item: { ...book, pdf: facts, draft: { ...book.draft!, title: PDF.title, isbn: facts.isbn } } })
    expect([value(view, 'title'), value(view, 'isbn')]).toEqual(['Harbour records', '9780306406157'])
    expect(view.get('.prks-field:has([data-field="isbn"])').text()).toContain('Taken from the e-book. Check it.')
    await view.get('[data-processing-picture]').trigger('error')
    expect(view.get('[data-processing-book-problem]').text()).toBe('This e-book has no cover.')
    await view.setProps({ item: { ...book, pdf: { ...facts, state: 'protected' as const } } })
    expect(view.get('[data-processing-book-problem]').text()).toContain('protected by its shop')
  })

  it('takes marked text of the PDF as title and author, but not while an import runs', async () => {
    const uses = viewer()
    const view = mount(ProcessingQueueCard, { props: { ...props, item: blank, beside: true } })
    await flushPromises()
    expect(view.find('[role="tab"]').exists()).toBe(false)
    expect(uses[0]!.map(use => use.label)).toEqual(['Use as title', 'Use as author'])
    uses[0]![0]!.take('Tide tables')
    uses[0]![1]!.take('B. Kovac')
    await flushPromises()
    expect([value(view, 'title'), value(view, 'author_text')]).toEqual(['Tide tables', 'B. Kovac'])
    expect(view.get('[data-processing-taken]').text()).toBe('Author: B. Kovac')
    await view.setProps({ action: 'import' })
    uses[0]![0]!.take('Late')
    expect(value(view, 'title')).toBe('Tide tables')
  })

  it('checks the PDF once, when its card is first shown', async () => {
    const inspect = vi.fn(async () => 'locked')
    vi.stubGlobal('prksInspectPdf', inspect)
    const locked = { ...blank, pdf: { ...PDF, state: 'protected' as const, page_count: null, title: '' } }
    const view = mount(ProcessingQueueCard, { props: { ...props, item: locked, active: false } })
    await flushPromises()
    expect(inspect).not.toHaveBeenCalled()
    await view.setProps({ active: true })
    await flushPromises()
    expect(view.get('[data-prks-pdf-notice="locked"]').text()).toContain('needs a password')
    await view.setProps({ active: false })
    await view.setProps({ active: true })
    expect(inspect).toHaveBeenCalledOnce()
  })

  it('walks the two tabs with the arrow keys', async () => {
    const view = mount(ProcessingQueueCard, { props: { ...props, item: blank, tab: 'details' } })
    await view.get('[data-processing-tab="details"]').trigger('keydown', { key: 'ArrowRight' })
    await view.get('[data-processing-tab="details"]').trigger('keydown', { key: 'Home' })
    expect(view.emitted('update:tab')).toEqual([['pdf'], ['details']])
  })

  it('says why a waiting video does not play, and gives it to download', async () => {
    let there = true
    vi.stubGlobal('fetch', vi.fn(async () => { if (!there) throw new TypeError('offline'); return new Response(null, { status: 200 }) }))
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    const view = mount(ProcessingQueueCard, { props: { ...props, item: { ...blank, media_format: 'mov', original_filename: 'talk.mov' }, tab: 'pdf' } })
    const video = view.get<HTMLVideoElement>('[data-processing-video]')
    const problem = () => view.find('[data-processing-media-problem]')
    expect(problem().exists()).toBe(false)
    await video.trigger('error')
    await flushPromises()
    expect(problem().text()).toContain('cannot play this MOV file')
    expect(problem().get('a').attributes()).toMatchObject({ href: '/api/processing-items/a/sound', download: 'talk.mov' })
    await video.trigger('loadedmetadata')
    expect(problem().text()).toContain('plays only the sound')
    Object.defineProperty(video.element, 'videoWidth', { value: 640 })
    await video.trigger('loadedmetadata')
    expect(problem().exists()).toBe(false)
    there = false
    await video.trigger('error')
    await flushPromises()
    expect(problem().text()).toContain('Check the connection')
    await problem().get('button').trigger('click')
    expect([load.mock.calls.length, problem().exists()]).toEqual([1, false])
  })
})
