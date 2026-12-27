import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import '../../../../frontend/js/research-links.js'
import CreateFormsHost from './CreateFormsHost.vue'
import { beginOpening, dismissDialogInnerLayer, hideDialogs, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { saveNewFile } from './new-file/save'

vi.mock('./new-file/save', { spy: true })

const byId = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T

function open(): void {
  showDialog('work-modal')
  beginOpening('work-modal')
}

let unmount: () => void

beforeEach(() => {
  vi.stubGlobal('fetchPersons', async () => [])
  vi.stubGlobal('fetchFolders', async () => [{ id: 'coast', title: 'Coast' }])
  const wrapper = mount(CreateFormsHost, { attachTo: document.body })
  unmount = () => wrapper.unmount()
})

afterEach(() => {
  unmount()
  document.body.innerHTML = ''
  resetDialogsForTest()
  vi.useRealTimers()
  vi.mocked(saveNewFile).mockClear()
  vi.unstubAllGlobals()
})

describe('New File form', () => {
  it.each([
    ['work-date', 'work-date-error'],
    ['work-video-published-date', 'work-video-published-date-error'],
  ])('marks only %s invalid when it is left unreadable', async (id, error) => {
    open()
    await flushPromises()
    const input = byId(id)
    input.value = '31/31/2020'
    input.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(Array.from(document.querySelectorAll('#work-modal [aria-invalid="true"]'), el => el.id)).toEqual([id])
    expect(input.getAttribute('aria-describedby')).toBe(error)
    expect(byId(error).textContent).toContain('dd/mm/yyyy')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(input.hasAttribute('aria-invalid')).toBe(false)
  })

  it('submits on Enter in Title and points at the missing PDF', async () => {
    open()
    await flushPromises()
    byId('work-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(byId('work-file-error').textContent).toBe('Choose a PDF file.')
    expect(document.activeElement?.id).toBe('upload-drop-zone')
    expect(document.querySelector('#work-modal .modal-body--scroll')?.hasAttribute('inert')).toBe(false)
  })

  it('opens the closed section that holds the first error', async () => {
    open()
    await flushPromises()
    byId('work-title').value = 'Dated'
    const file = new File(['%PDF-1.4'], 'dated.pdf', { type: 'application/pdf' })
    Object.defineProperty(byId('work-file'), 'files', { value: [file], configurable: true })
    byId('work-file').dispatchEvent(new Event('change'))
    await vi.waitFor(() => expect(byId('upload-selected-file-name').textContent).toBe('dated.pdf'))
    byId('work-date').value = '31/31/2020'
    const section = byId<HTMLDetailsElement>('work-upload-biblio-details')
    const body = section.querySelector('.work-upload-meta__details-body')
    expect([section.open, body?.hasAttribute('inert')]).toEqual([false, true])
    byId('save-work-btn').click()
    await flushPromises()
    expect([section.open, body?.hasAttribute('inert')]).toEqual([true, false])
    expect(document.activeElement?.id).toBe('work-date')
  })

  it('closes an open list before the dialog', async () => {
    open()
    await flushPromises()
    byId('work-folder-search').focus()
    await nextTick()
    expect(byId('folder-results').classList).toContain('is-open')
    expect(dismissDialogInnerLayer('work-modal')).toBe(true)
    await nextTick()
    expect(byId('folder-results').classList).not.toContain('is-open')
    expect(dismissDialogInnerLayer('work-modal')).toBe(false)
  })

  it('drops the lists an earlier opening loaded late', async () => {
    const answers: Array<(rows: unknown[]) => void> = []
    vi.stubGlobal('fetchFolders', () => new Promise(resolve => { answers.push(resolve) }))
    open()
    hideDialogs()
    open()
    answers[1]([{ id: 'coast', title: 'Coast' }])
    await flushPromises()
    answers[0]([{ id: 'old', title: 'Old' }])
    await flushPromises()
    byId('work-folder-search').focus()
    await nextTick()
    const rows = Array.from(document.querySelectorAll('#folder-results .result-item strong'), el => el.textContent)
    expect(rows).toEqual(['Uncategorized', 'Coast'])
  })

  it('creates a video with its picked tag and opens the Work', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-17T23:59:00Z') })
    const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W/1' } }))
    const navigate = vi.fn()
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('prksExtractYoutubeVideoId', () => 'id')
    vi.stubGlobal('prksTagMatchesQuery', () => true)
    vi.stubGlobal('fetchTags', async () => [{ id: 'T-1', name: 'Marsh' }])
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Lecture' })))
    open()
    await flushPromises()
    document.querySelector<HTMLElement>('[data-kind="video"]')?.click()
    byId('work-video-url').value = 'https://youtu.be/id'
    byId('upload-tag-search').focus()
    await flushPromises()
    document.querySelector('#upload-tag-results .result-item')
      ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    byId('save-work-btn').click()
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('#/works/W%2F1'))
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toMatchObject({
      title: 'Lecture',
      urldate: '2026-11-17',
    })
    expect(create.mock.calls[0][1]).toEqual({ tags: [{ id: 'T-1', name: 'Marsh' }], people: [] })
  })

  it('saves the file only after its new tag and playlist exist, and with both', async () => {
    let finishTag!: (created: { entity_id: string }) => void
    let finishPlaylist!: (id: string) => void
    const create = vi.fn(async (_fields: unknown, _options: unknown) => ({ create: { entity_id: 'W-1' } }))
    vi.stubGlobal('prksCreateWorkDurably', create)
    vi.stubGlobal('prksNavigate', vi.fn())
    vi.stubGlobal('prksExtractYoutubeVideoId', () => 'id')
    vi.stubGlobal('prksTagMatchesQuery', () => false)
    vi.stubGlobal('fetchTags', async () => [])
    vi.stubGlobal('fetchPlaylists', async () => [])
    vi.stubGlobal('prksCreateTagDurably', () => new Promise(resolve => { finishTag = resolve }))
    vi.stubGlobal('createPlaylist', () => new Promise(resolve => { finishPlaylist = resolve }))
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Lecture' })))
    open()
    await flushPromises()
    document.querySelector<HTMLElement>('[data-kind="video"]')?.click()
    byId('work-video-url').value = 'https://youtu.be/id'
    for (const [id, name] of [['upload-tag-search', 'Fen'], ['work-video-playlist-search', 'Coast']]) {
      const input = byId(id)
      input.focus()
      input.value = name
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flushPromises()
      document.querySelector('#work-modal .result-item--create')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      await flushPromises()
    }
    byId('save-work-btn').click()
    await flushPromises()
    finishPlaylist('P-1')
    await flushPromises()
    expect(create).not.toHaveBeenCalled()
    finishTag({ entity_id: 'T-1' })
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create.mock.calls[0]).toMatchObject([
      { playlist_id: 'P-1' },
      { tags: [{ id: 'T-1', name: 'Fen' }] },
    ])
  })

  it('stales the cached pages that show a new file, and never Recent', async () => {
    const called: string[] = []
    for (const name of [
      'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged', 'prksMarkWorksBrowseChanged',
      'prksMarkRecentlyAddedChanged', 'prksMarkFoldersDomainChanged', 'prksMarkRecentChanged',
    ]) vi.stubGlobal(name, () => called.push(name))
    open()
    await flushPromises()
    byId('save-work-btn').click()
    await vi.waitFor(() => expect(saveNewFile).toHaveBeenCalledOnce())
    const { markCreated } = vi.mocked(saveNewFile).mock.calls[0]![0]

    const cards = ['prksMarkFoldersDomainChanged', 'prksMarkRecentlyAddedChanged', 'prksMarkWorksBrowseChanged']
    markCreated({ people: false })
    expect(called.splice(0).sort()).toEqual(cards)
    markCreated({ people: true })
    expect(called.sort()).toEqual([...cards, 'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged'].sort())
  })
})
