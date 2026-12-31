import '../../../../frontend/js/research-links.js'
import { sendToProcessing } from '../add-source/to-processing'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrksApiError } from '../../api/http'
import { processingItemRow } from '../../api/processing-items.fixtures'
import type { ProcessingItemImported } from '../../api/processing-items'
import { readOnly } from '../library-role/role'
import ProcessingQueueRoute from './ProcessingQueueRoute.vue'
import { ProcessingQueue, type ProcessingQueueApi } from './queue'
import { alikeOfAdded, forgetAlike } from '../alike/added'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function deferredImports(): { api: ProcessingQueueApi, finish: () => void } {
  let finish: () => void = () => {}
  const answer = (id: string): ProcessingItemImported => ({ itemId: id, workId: `W-${id}`, title: 'Tide', created: true })
  const api = {
    list: vi.fn(async () => ({ items: [processingItemRow({ id: 'a', original_filename: 'a.pdf' })], nextCursor: null })),
    upload: vi.fn(),
    item: vi.fn(async (id: string) => processingItemRow({ id })),
    update: vi.fn(),
    remove: vi.fn(),
    importOne: vi.fn((id: string) => new Promise<ProcessingItemImported>((resolve) => {
      finish = () => resolve(answer(id))
    })),
    importMany: vi.fn((ids: readonly string[]) => new Promise((resolve) => {
      finish = () => resolve(ids.map((id) => ({
        item_id: id, ok: true, work_id: `W-${id}`, title: 'Tide', created: true, code: null, message: null, item: null,
      })))
    })),
  } as unknown as ProcessingQueueApi
  return { api, finish: () => finish() }
}

function fields(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll('[data-processing-item-id="a"] [data-field]')
}

describe('Processing queue page', () => {
  it('keeps typed edits for a member who becomes a Reader, and shows a clean queue as read-only', async () => {
    const { api } = deferredImports()
    const wrapper = mount(ProcessingQueueRoute, { props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] } })
    try {
      await flushPromises()
      const title = () => wrapper.find<HTMLInputElement>('[data-processing-item-id="a"] [data-field="title"]')
      readOnly.value = true
      await flushPromises()
      expect(title().exists()).toBe(false)
      expect(wrapper.find('[data-prks-role="processing-read-only"]').exists()).toBe(true)
      readOnly.value = false
      await flushPromises()
      await title().setValue('Typed title')
      readOnly.value = true
      await flushPromises()
      expect(title().element.value).toBe('Typed title')
      sendToProcessing([new File(['%PDF-'], 'b.pdf')], '')
      await flushPromises()
      expect(api.upload).not.toHaveBeenCalled()
      await wrapper.get('[data-processing-item-id="a"] form').trigger('submit')
      expect(api.update).not.toHaveBeenCalled()
      readOnly.value = false
      await flushPromises()
      expect(title().element.value).toBe('Typed title')
    } finally {
      readOnly.value = false
      wrapper.unmount()
    }
  })

  it.each([
    ['all done after files came in', [{ id: 'W1' }], 'All done'],
    ['nothing yet in a new library', [], 'Nothing here yet'],
  ])('says %s', async (_name, files, heading) => {
    vi.stubGlobal('prksOfflineRecentlyAddedFetch', async () => files)
    vi.stubGlobal('prksResolveOfflineRecentlyAdded', (rows: unknown) => rows)
    const { api } = deferredImports()
    let answer: (page: { items: never[], nextCursor: null }) => void = () => {}
    vi.mocked(api.list).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const queue = new ProcessingQueue(api)
    const wrapper = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    expect(wrapper.find('[data-processing-empty]').exists()).toBe(false)
    answer({ items: [], nextCursor: null })
    await flushPromises()
    expect(wrapper.get('[data-processing-empty] h2').text()).toBe(heading)
    expect(wrapper.findAll('[data-processing-upload]')).toHaveLength(1)
    queue.state.uploading = 1
    await flushPromises()
    expect(wrapper.find('[data-processing-empty] h2').exists()).toBe(false)
    wrapper.unmount()
  })

  it('does not say that all is done when the queue cannot be read or a file needs attention', async () => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockRejectedValueOnce(new Error('no answer')).mockResolvedValue({ items: [], nextCursor: null })
    vi.mocked(api.upload).mockRejectedValue(new Error('no answer'))
    const queue = new ProcessingQueue(api)
    const wrapper = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    expect(wrapper.find('[data-processing-load-error]').exists()).toBe(true)
    expect(wrapper.find('[data-processing-empty]').exists()).toBe(false)
    await queue.load()
    await flushPromises()
    expect(wrapper.get('[data-processing-empty]').text()).toContain('All done')
    await queue.upload([new File(['x'], 'broken.pdf')])
    await flushPromises()
    expect(wrapper.get('[data-processing-empty]').text()).toBe('No PDF files waiting for processing.')
    wrapper.unmount()
  })

  it('selects and clears idle cards while another card is saving', async () => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: [processingItemRow({ id: 'a' }), processingItemRow({ id: 'b' })], nextCursor: null,
    })
    const queue = new ProcessingQueue(api)
    const wrapper = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    queue.state.busy.set('a', 'save')
    await flushPromises()
    const selectAll = wrapper.get('[data-processing-select-all]')
    expect(selectAll.attributes('disabled')).toBeUndefined()
    await selectAll.setValue(true)
    expect([...queue.state.selected]).toEqual(['b'])
    await selectAll.setValue(false)
    expect(queue.state.selected.size).toBe(0)
    wrapper.unmount()
  })

  it.each([1, 2])('gives each of %i files one checkbox', async (count) => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b'].slice(0, count).map((id) => processingItemRow({ id })), nextCursor: null,
    })
    const wrapper = mount(ProcessingQueueRoute, { props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] } })
    await flushPromises()
    const boxes = wrapper.findAll('input[type=checkbox]').filter((box) => box.attributes('data-processing-select-all') === undefined)
    expect(boxes).toHaveLength(count)
    expect(wrapper.find('[data-processing-select-all]').exists()).toBe(count > 1)
    wrapper.unmount()
  })

  it('names the queued PDF and preserves the unsaved draft on cancel', async () => {
    const { api } = deferredImports()
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    vi.stubGlobal('prksConfirmDestructive', confirm)
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] },
    })
    await flushPromises()
    const title = wrapper.get<HTMLInputElement>('[data-field="title"]')
    await title.setValue('Revised')
    const remove = wrapper.get('[data-processing-remove]')
    await remove.trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith({
      title: 'Delete “a.pdf”?',
      message: 'This permanently deletes the queued PDF and its draft, including your unsaved edits.',
      confirmLabel: 'Delete queued PDF',
    })
    expect(api.remove).not.toHaveBeenCalled()
    expect(title.element.value).toBe('Revised')
    await remove.trigger('click')
    await flushPromises()
    expect(api.remove).toHaveBeenCalledExactlyOnceWith('a')
    wrapper.unmount()
  })

  it('removes the reviewed file when a refresh replaces its row during the confirmation', async () => {
    const { api } = deferredImports()
    let answer: (yes: boolean) => void = () => {}
    vi.stubGlobal('prksConfirmDestructive', () => new Promise<boolean>((resolve) => { answer = resolve }))
    const queue = new ProcessingQueue(api)
    const wrapper = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    await wrapper.get('[data-processing-remove]').trigger('click')
    queue.state.items.splice(0, 1, { ...queue.state.items[0]!, revision: queue.state.items[0]!.revision + 1 })
    await flushPromises()
    answer(true)
    await flushPromises()
    expect(api.remove).toHaveBeenCalledExactlyOnceWith('a')
    wrapper.unmount()
  })

  it('shows the PDF of the open file only, and keeps the tab and the edits from file to file', async () => {
    const { api } = deferredImports()
    const destroy = vi.fn()
    const mountPdf = vi.fn(async (..._args: unknown[]) => ({ destroy }))
    vi.stubGlobal('prksMountPdfPreview', mountPdf)
    vi.mocked(api.list).mockResolvedValue({
      items: [processingItemRow({ id: 'a' }), processingItemRow({ id: 'b' })], nextCursor: null,
    })
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] },
    })
    await flushPromises()
    const title = wrapper.get<HTMLInputElement>('[data-field="title"]')
    await title.setValue('Revised')
    expect(mountPdf).not.toHaveBeenCalled()
    await wrapper.get('[data-processing-tab="pdf"]').trigger('click')
    await flushPromises()
    expect(mountPdf.mock.calls.map(call => call[1])).toEqual(['/api/processing-items/a/pdf'])
    await wrapper.get('[data-processing-row="b"] [aria-current], [data-processing-row="b"] .prks-btn').trigger('click')
    await flushPromises()
    expect(destroy).toHaveBeenCalledOnce()
    expect(mountPdf.mock.calls.map(call => call[1])).toEqual(['/api/processing-items/a/pdf', '/api/processing-items/b/pdf'])
    expect(title.element.value).toBe('Revised')
    wrapper.unmount()
  })

  it('steps through drafts independently of selection and keeps the next file after removal', async () => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b', 'c'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
      nextCursor: null,
    })
    const queue = new ProcessingQueue(api)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    const back = view.get('[data-processing-previous]')
    const next = view.get('[data-processing-next]')
    expect(back.attributes('disabled')).toBeDefined()
    const title = view.get('[data-processing-item-id="a"] [data-field="title"]')
    await title.setValue('My edited title')
    await view.get('[data-processing-row] input').setValue(true)
    expect((view.get('[data-processing-select-all]').element as HTMLInputElement).indeterminate).toBe(true)
    await next.trigger('click')
    expect(view.get('[data-processing-position]').text()).toBe('2 / 3')
    expect(view.get('[aria-current="true"]').text()).toContain('b.pdf')
    queue.state.items.splice(1, 1)
    await flushPromises()
    expect(view.get('[aria-current="true"]').text()).toContain('c.pdf')
    expect(next.attributes('disabled')).toBeDefined()
    await back.trigger('click')
    expect((title.element as HTMLInputElement).value).toBe('My edited title')
    expect([...queue.state.selected]).toEqual(['a'])
    view.unmount()
  })

  it('keeps the next surviving PDF active when one change removes several', async () => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
      nextCursor: null,
    })
    const queue = new ProcessingQueue(api)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    const current = () => view.get('[aria-current="true"]').text()
    await view.get('[data-processing-next]').trigger('click')
    expect(current()).toContain('b.pdf')
    queue.state.items.splice(0, 2)
    await flushPromises()
    expect(current()).toContain('c.pdf')
    for (let i = 0; i < 3; i++) await view.get('[data-processing-next]').trigger('click')
    expect(current()).toContain('f.pdf')
    queue.state.items.splice(2, 2)
    await flushPromises()
    expect(current()).toContain('d.pdf')
    view.unmount()
  })

  it('hands focus to the other step button when one end is reached', async () => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
      nextCursor: null,
    })
    const queue = new ProcessingQueue(api)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
    await flushPromises()
    const back = view.get<HTMLButtonElement>('[data-processing-previous]').element
    const next = view.get<HTMLButtonElement>('[data-processing-next]').element
    next.focus()
    next.click()
    await flushPromises()
    expect(next.disabled).toBe(true)
    expect(document.activeElement).toBe(back)
    back.click()
    await flushPromises()
    expect(document.activeElement).toBe(next)
    view.unmount()
  })

  it('keeps step focus when an import moves the queue end', async () => {
    for (const focusNext of [true, false]) {
      const { api, finish } = deferredImports()
      vi.mocked(api.list).mockResolvedValue({
        items: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
        nextCursor: null,
      })
      const queue = new ProcessingQueue(api)
      const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
      await flushPromises()
      for (const id of ['c', 'd', 'e', 'f']) queue.toggle(id, true)
      await flushPromises()
      await view.get('[data-processing-import-selected]').trigger('click')
      const back = view.get<HTMLButtonElement>('[data-processing-previous]').element
      const next = view.get<HTMLButtonElement>('[data-processing-next]').element
      const upload = view.get<HTMLButtonElement>('[data-processing-upload]').element
      expect(view.get<HTMLInputElement>('[data-processing-select-all]').element.disabled).toBe(true)
      next.focus()
      next.click()
      await flushPromises()
      expect(view.get('[aria-current="true"]').text()).toContain('b.pdf')
      if (!focusNext) upload.focus()
      finish()
      await flushPromises()
      expect(next.disabled).toBe(true)
      expect(document.activeElement).toBe(focusNext ? back : upload)
      view.unmount()
    }
  })

  it('keeps focus on a step that stays available after an import removes the active middle PDF', async () => {
    const { api, finish } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
      nextCursor: null,
    })
    const queue = new ProcessingQueue(api)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
    await flushPromises()
    queue.toggle('b', true)
    await flushPromises()
    await view.get('[data-processing-import-selected]').trigger('click')
    const back = view.get<HTMLButtonElement>('[data-processing-previous]').element
    await view.get('[data-processing-next]').trigger('click')
    back.focus()
    finish()
    await flushPromises()
    expect(view.get('[aria-current="true"]').text()).toContain('c.pdf')
    expect(back.disabled).toBe(false)
    expect(document.activeElement).toBe(back)
    view.unmount()
  })

  it('moves step focus to Upload when an import empties the queue', async () => {
    const { api, finish } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
      nextCursor: null,
    })
    const queue = new ProcessingQueue(api)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
    await flushPromises()
    queue.toggle('a', true)
    queue.toggle('b', true)
    await flushPromises()
    await view.get('[data-processing-import-selected]').trigger('click')
    const next = view.get<HTMLButtonElement>('[data-processing-next]').element
    next.focus()
    finish()
    await flushPromises()
    expect(view.find('[data-processing-next]').exists()).toBe(false)
    expect(document.activeElement).toBe(view.get('[data-processing-upload]').element)
    view.unmount()
  })

  it('moves step focus to the heading when an import empties the queue during an upload', async () => {
    const { api, finish } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: ['a', 'b'].map(id => processingItemRow({ id, original_filename: id + '.pdf' })),
      nextCursor: null,
    })
    let uploaded!: (value: Awaited<ReturnType<ProcessingQueueApi['upload']>>) => void
    vi.mocked(api.upload).mockImplementation(() => new Promise((resolve) => { uploaded = resolve }))
    const queue = new ProcessingQueue(api)
    const view = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] }, attachTo: document.body })
    await flushPromises()
    queue.toggle('a', true)
    queue.toggle('b', true)
    await flushPromises()
    await view.get('[data-processing-import-selected]').trigger('click')
    const upload = queue.upload([new File(['%PDF-'], 'c.pdf', { type: 'application/pdf' })])
    await flushPromises()
    view.get<HTMLButtonElement>('[data-processing-next]').element.focus()
    finish()
    await flushPromises()
    const heading = view.get('h1').element
    expect(document.activeElement).toBe(heading)
    uploaded({ item: processingItemRow({ id: 'c', original_filename: 'c.pdf' }), created: true, duplicates: { items: [], more_items: false, more_works: false, works: [] } })
    await upload
    await flushPromises()
    expect(view.text()).toContain('c.pdf')
    expect(document.activeElement).toBe(heading)
    view.unmount()
  })

  for (const outcome of ['saved', 'failed', 'edited'] as const) {
    it('imports only a successfully saved, unchanged draft (' + outcome + ')', async () => {
      const { api } = deferredImports()
      let complete!: (item: ReturnType<typeof processingItemRow>) => void
      const update = new Promise<ReturnType<typeof processingItemRow>>((resolve) => { complete = resolve })
      vi.mocked(api.update).mockImplementation(async () => {
        if (outcome === 'failed') throw new Error('Update refused')
        return update
      })
      const wrapper = mount(ProcessingQueueRoute, {
        props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] },
      })
      await flushPromises()
      const title = wrapper.get('[data-field="title"]')
      await title.setValue('Revised')
      const button = wrapper.get('[data-processing-import]')
      expect(button.text()).toBe('Save and import')
      await button.trigger('click')
      expect(api.importOne).not.toHaveBeenCalled()
      if (outcome === 'edited') await title.setValue('More recent')
      complete(processingItemRow({ id: 'a', revision: 2, draft: { ...processingItemRow().draft!, title: 'Revised' } }))
      await flushPromises()
      expect(api.update).toHaveBeenCalledOnce()
      expect(api.importOne).toHaveBeenCalledTimes(outcome === 'saved' ? 1 : 0)
      expect((title.element as HTMLInputElement).value).toBe(outcome === 'edited' ? 'More recent' : 'Revised')
      wrapper.unmount()
    })
  }

  it('offers the folder picked for one PDF on the next PDF', async () => {
    const { api } = deferredImports()
    vi.mocked(api.list).mockResolvedValue({
      items: [processingItemRow({ id: 'a', original_filename: 'a.pdf' }), processingItemRow({ id: 'b', original_filename: 'b.pdf' })],
      nextCursor: null,
    })
    const folders = Array.from({ length: 8 }, (_, n) => ({ value: String(n), label: 'Folder ' + n }))
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue: new ProcessingQueue(api), folders, docTypes: [] },
      attachTo: document.body,
    })
    await flushPromises()
    const card = (id: string) => wrapper.get(`[data-processing-item-id="${id}"]`)
    expect(card('a').find('.processing-recent-folder').exists()).toBe(false)
    await card('a').get('[data-field="target_folder_id"]').trigger('click')
    await card('a').get('[data-folder-option="5"]').trigger('mousedown')
    await wrapper.findAll('.processing-review__queue button').find((b) => b.text().includes('b.pdf'))!.trigger('click')
    const reuse = card('b').get('.processing-recent-folder')
    expect(reuse.text()).toBe('Use Folder 5 again')
    await reuse.trigger('click')
    expect(card('b').get('[data-field="target_folder_id"]').text()).toBe('Folder 5')
    expect(card('b').find('.processing-recent-folder').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps a newer draft for review when another tab saves before Save and import completes', async () => {
    const { api } = deferredImports()
    const mine = processingItemRow({ id: 'a', revision: 2, draft: { ...processingItemRow().draft!, title: 'Mine' } })
    const theirs = processingItemRow({ id: 'a', revision: 3, draft: { ...mine.draft!, title: 'Theirs' } })
    vi.mocked(api.update).mockResolvedValue(mine)
    vi.mocked(api.importOne).mockImplementation(async (id, choice) => {
      // The second tab saved while the response to our write was in flight.
      if (choice && choice.revision !== theirs.revision) {
        throw new PrksApiError('REVISION_CONFLICT', 409, 'REVISION_CONFLICT', {
          message: 'The item changed since that revision.', item: theirs,
        })
      }
      return { itemId: id, workId: 'W-other', title: 'Tide', created: true }
    })
    const queue = new ProcessingQueue(api)
    const wrapper = mount(ProcessingQueueRoute, { props: { queue, folders: [], docTypes: [] } })
    await flushPromises()
    await wrapper.get('[data-field="title"]').setValue('Mine')
    await wrapper.get('[data-processing-import]').trigger('click')
    await flushPromises()
    expect(api.importOne).toHaveBeenCalledExactlyOnceWith('a', { revision: 2 })
    expect(queue.state.imported).toHaveLength(0)
    expect(queue.state.items[0].revision).toBe(3)
    expect(wrapper.text()).toContain('The item changed since that revision.')
    expect((wrapper.get('[data-field="title"]').element as HTMLInputElement).value).toBe('Theirs')
    wrapper.unmount()
  })

  for (const mode of ['single', 'batch'] as const) {
    it(`locks a draft's fields while its ${mode} import is in flight`, async () => {
      const { api, finish } = deferredImports()
      const wrapper = mount(ProcessingQueueRoute, {
        props: { queue: new ProcessingQueue(api), folders: [{ value: 'n', label: 'North' }], docTypes: [] },
        attachTo: document.body,
      })
      await flushPromises()
      expect(wrapper.find('[data-processing-import-selected]').exists()).toBe(false)
      expect(wrapper.get('[data-processing-upload]').attributes('title')).toBe('Upload PDFs')
      expect(wrapper.get('[data-processing-remove]').attributes('title')).toBe('Delete')
      expect(fields(wrapper)).toHaveLength(7)
      // Each draft control is a shared PrksField, named by its label.
      for (const field of fields(wrapper)) {
        expect(field.element.closest('.prks-field')).not.toBeNull()
        const [labelId, valueId] = (field.attributes('aria-labelledby') ?? '').split(' ')
        const label = document.getElementById(labelId!)
        if (field.attributes('data-field') === 'target_folder_id') {
          expect(document.getElementById(valueId!)?.textContent?.trim()).toBe('No folder')
        }
        expect(label?.tagName).toBe('LABEL')
      }
      expect(fields(wrapper).every((field) => field.attributes('disabled') === undefined)).toBe(true)

      if (mode === 'single') {
        await wrapper.find('[data-processing-item-id="a"] [data-processing-import]').trigger('click')
      } else {
        await wrapper.find('[data-processing-item-id="a"] [data-processing-select]').setValue(true)
        await wrapper.find('[data-processing-import-selected]').trigger('click')
      }
      await flushPromises()
      expect(wrapper.get('[data-processing-import]').attributes('aria-busy')).toBe('true')
      expect(wrapper.get('[data-processing-save]').attributes('aria-busy')).toBeUndefined()
      expect(wrapper.get('[data-processing-remove]').attributes('aria-busy')).toBeUndefined()
      if (mode !== 'single') {
        expect(wrapper.get('[data-processing-import-selected]').text()).toBe('Importing…')
        expect(wrapper.get('[data-processing-select]').attributes('disabled')).toBeDefined()
      }
      // Sent, not answered: no edit can be typed that the import would discard.
      expect(fields(wrapper).every((field) => field.attributes('disabled') !== undefined)).toBe(true)

      finish()
      await flushPromises()
      expect(wrapper.find('[data-processing-item-id="a"]').exists()).toBe(false)
      wrapper.unmount()
    })
  }

  it('keeps an unsaved edit when a refresh brings a newer revision of the same item', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [processingItemRow({ id: 'a', revision: 1 })], nextCursor: null })
      .mockResolvedValueOnce({
        items: [processingItemRow({ id: 'a', revision: 2, draft: { ...processingItemRow().draft!, title: 'Saved elsewhere' } })],
        nextCursor: null,
      })
    const update = vi.fn(async () => processingItemRow({ id: 'a', revision: 2 }))
    const api = { list, upload: vi.fn(), update, remove: vi.fn(), importOne: vi.fn(), importMany: vi.fn() } as unknown as ProcessingQueueApi
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] },
      attachTo: document.body,
    })
    await flushPromises()
    const title = () => wrapper.find<HTMLInputElement>('[data-processing-item-id="a"] [data-field="title"]')
    await title().setValue('Typed here')

    await wrapper.find('[data-processing-refresh]').trigger('click')
    await flushPromises()
    expect(list).toHaveBeenCalledTimes(2)
    expect(title().element.value).toBe('Typed here')
    expect(wrapper.find('[data-processing-item-id="a"] [data-processing-save-status]').text()).toContain('Unsaved changes')

    // The save goes at the revision the edit was made on, so the server decides.
    await wrapper.find('[data-processing-item-id="a"] form').trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('a', 1, expect.objectContaining({ title: 'Typed here' }))
    wrapper.unmount()
  })

  it.each([
    ['its title', 'details', 'prks-pq-b-title'],
    ['its PDF, with the tab that was chosen,', 'pdf', 'prks-pq-b-tab-pdf'],
  ])('opens the next file for %s after an import', async (_name, tab, focused) => {
    const { api, finish } = deferredImports()
    vi.stubGlobal('prksMountPdfPreview', async () => ({ destroy: vi.fn() }))
    vi.mocked(api.list).mockResolvedValue({ items: ['a', 'b'].map(id => processingItemRow({ id })), nextCursor: null })
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] }, attachTo: document.body,
    })
    await flushPromises()
    await wrapper.get(`[data-processing-item-id="a"] [data-processing-tab="${tab}"]`).trigger('click')
    const button = wrapper.get<HTMLElement>('[data-processing-item-id="a"] [data-processing-import]')
    button.element.focus()
    await button.trigger('click')
    finish()
    await flushPromises()
    expect(document.activeElement?.id).toBe(focused)
    expect(wrapper.find('[data-processing-departure="a"]').exists()).toBe(true)
    // One file is left, and the list stays: the form keeps its place.
    expect(wrapper.findAll('[data-processing-row]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('says what an import made and moves focus from the card that left to the new Work', async () => {
    const { api, finish } = deferredImports()
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] }, attachTo: document.body,
    })
    await flushPromises()
    const button = wrapper.get<HTMLElement>('[data-processing-import]')
    button.element.focus()
    await button.trigger('click')
    finish()
    await flushPromises()
    expect(document.activeElement?.getAttribute('href')).toBe('#/works/W-a')
    expect(document.activeElement?.closest('[data-processing-departure="a"]')?.textContent).toContain('Imported “Tide”.')
    expect(wrapper.get('[data-processing-activity-status]').text()).toBe('Imported “Tide”.')
    wrapper.unmount()
  })

  it('moves focus to the last Work of a batch, but not away from where the person went on', async () => {
    for (const elsewhere of [false, true]) {
      const { api, finish } = deferredImports()
      const wrapper = mount(ProcessingQueueRoute, {
        props: { queue: new ProcessingQueue(api), folders: [], docTypes: [] }, attachTo: document.body,
      })
      await flushPromises()
      await wrapper.get('[data-processing-select]').setValue(true)
      const button = wrapper.get<HTMLElement>('[data-processing-import-selected]')
      button.element.focus()
      await button.trigger('click')
      const other = document.body.appendChild(document.createElement('input'))
      if (elsewhere) other.focus()
      finish()
      await flushPromises()
      if (elsewhere) expect(document.activeElement).toBe(other)
      else expect(document.activeElement?.getAttribute('href')).toBe('#/works/W-a')
      wrapper.unmount()
      other.remove()
    }
  })

  it('offers to merge the imported file into each Work its upload duplicates', async () => {
    const duplicates = { items: [], works: [{ id: 'W-OLD', title: 'Old copy' }], more_items: false, more_works: false }
    const api = {
      list: vi.fn(async () => ({ items: [], nextCursor: null })),
      upload: vi.fn(async () => ({ item: processingItemRow({ id: 'a', original_filename: 'a.pdf' }), created: true, duplicates })),
      update: vi.fn(),
      remove: vi.fn(),
      importOne: vi.fn(async (id: string): Promise<ProcessingItemImported> => ({ itemId: id, workId: 'W-NEW', title: 'Tide', created: true })),
      importMany: vi.fn(),
    } as unknown as ProcessingQueueApi
    const open = vi.fn()
    window.prksOpenWorkMerge = open
    const opener = { tabId: 'tab-1', owns: () => true }
    const queue = new ProcessingQueue(api)
    const wrapper = mount(ProcessingQueueRoute, {
      props: { queue, folders: [], docTypes: [], opener },
      attachTo: document.body,
    })
    await flushPromises()
    await queue.upload([new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' })])
    await flushPromises()
    const note = () => wrapper.find('[data-processing-upload-state="done"]')
    expect(note().find('a[href="#/works/W-OLD"]').text()).toBe('Old copy')
    // Not imported yet: no Work exists to merge away.
    expect(note().find('[data-processing-merge-into]').exists()).toBe(false)

    await queue.importOne('a')
    await flushPromises()
    expect(note().exists()).toBe(false)
    const offer = () => wrapper.find('[data-processing-alike="W-NEW"]')
    expect(offer().text()).toContain('Same file as')
    const merge = offer().find('[data-processing-merge-into="W-OLD"]')
    expect(merge.attributes('aria-label')).toBe('Merge the imported file into Old copy')
    await merge.trigger('click')
    expect(open).toHaveBeenCalledWith({ id: 'W-NEW' }, {
      target: expect.objectContaining({ id: 'W-OLD', title: 'Old copy' }),
      returnFocus: merge.element,
      opener,
    })
    // The page of the new Work reads the same offer.
    expect(alikeOfAdded('W-NEW').map(({ id, match }) => [id, match])).toEqual([['W-OLD', 'file']])
    forgetAlike('W-NEW')
    await flushPromises()
    expect(offer().exists()).toBe(false)
    delete window.prksOpenWorkMerge
    wrapper.unmount()
  })
})
