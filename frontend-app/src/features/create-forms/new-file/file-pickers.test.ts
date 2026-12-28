import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFileTags from './NewFileTags.vue'
import NewFilePlaylist from './NewFilePlaylist.vue'
import '../../../../../frontend/js/research-links.js'
import uiSource from '../../../../../frontend/js/ui.js?raw'

beforeAll(async () => {
  const nodeModule = 'node:module'
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire: (url: string) => (id: string) => unknown
  }
  createRequire(import.meta.url)('../../../../../frontend/js/combobox-keys.js')
  // The production tag predicates.
  window.eval(uiSource)
})

function setup() {
  const state = createNewFileState()
  const modal = document.createElement('div')
  modal.id = 'work-modal'
  document.body.appendChild(modal)
  return { state, options: { attachTo: modal, global: { provide: { [NEW_FILE_STATE]: state } } } }
}

function pressEnter(input: HTMLInputElement): void {
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
}

afterEach(() => {
  document.getElementById('work-modal')?.remove()
  vi.unstubAllGlobals()
})

describe('New File tag choices', () => {
  it('ranks exact names and aliases before partial matches and does not offer a duplicate tag', async () => {
    vi.stubGlobal('fetchTags', async () => [
      ...Array.from({ length: 45 }, (_, i) => ({ id: String(i), name: `Marsh birds ${i}` })),
      { id: 'm', name: 'Marsh', aliases: ['Wetland'] },
    ])
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    await input.setValue(' MARSH ')
    await flushPromises()
    const rows = wrapper.findAll('.result-item')
    expect(rows).toHaveLength(40)
    expect(rows[0].text()).toBe('Marsh')
    await rows[0].trigger('mousedown')
    await input.setValue('wetland')
    await flushPromises()
    expect(wrapper.find('.result-item--create').exists()).toBe(false)
    expect(wrapper.get('.result-item').text()).toContain('Already added')
    await wrapper.get('.result-item').trigger('mousedown')
    expect(state.tags.value).toEqual([{ id: 'm', name: 'Marsh' }])
    wrapper.unmount()
  })

  it('folds case like the server, so a spelling variant finds the tag and offers no Create', async () => {
    vi.stubGlobal('fetchTags', async () => [
      { id: 's', name: 'Große Straße' },
      { id: 'w', name: 'Weg', aliases: ['Große Brücke'] },
    ])
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    await input.setValue('GROSSE STRASSE')
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Große Straße'])
    await wrapper.get('.result-item').trigger('mousedown')
    await input.setValue('grosse strasse')
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Große StraßeAlready added'])
    await input.setValue('GROSSE BRÜCKE')
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Große Brücke → Weg'])
    expect(state.tags.value).toEqual([{ id: 's', name: 'Große Straße' }])
    wrapper.unmount()
  })

  it('finds a tag typed without its accents and still offers the new spelling', async () => {
    vi.stubGlobal('fetchTags', async () => [
      { id: 'a', name: 'Estetika', aliases: ['Čulnost'] },
      { id: 'b', name: 'Čulno iskustvo' },
      { id: 'c', name: 'Čulno' },
    ])
    const { options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    const shown = async (query: string) => {
      await input.setValue(query)
      await flushPromises()
      return wrapper.findAll('.result-item').map(row => row.text())
    }
    expect(await shown('culno')).toEqual(['Čulnosimilar name', 'Čulno iskustvo', 'Čulnost → Estetika', 'Create tag "culno"'])
    expect(await shown('čulno')).toEqual(['Čulno', 'Čulno iskustvo', 'Čulnost → Estetika'])
    wrapper.unmount()
  })

  it('lists the tag a slip of the keyboard meant before the offer to create, and Enter adds it', async () => {
    vi.stubGlobal('fetchTags', async () => [
      { id: 'b', name: 'Botanical illustration', aliases: ['Plant drawing'] },
      { id: 'a', name: 'Art' },
      { id: 'w', name: 'Watercolour' },
    ])
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get<HTMLInputElement>('#upload-tag-search')
    input.element.focus()
    const shown = async (query: string) => {
      await input.setValue(query)
      await flushPromises()
      return wrapper.findAll('.result-item').map(row => row.text())
    }
    expect(await shown('Plnat drawing')).toEqual(['Botanical illustrationsimilar name', 'Create tag "Plnat drawing"'])
    expect(await shown('Ark')).toEqual(['Create tag "Ark"'])
    expect(await shown('Botancial illustration')).toEqual(['Botanical illustrationsimilar name', 'Create tag "Botancial illustration"'])
    pressEnter(input.element)
    await flushPromises()
    expect(state.tags.value).toEqual([{ id: 'b', name: 'Botanical illustration' }])
    wrapper.unmount()
  })

  it('never acts on an earlier query or opening while the next read is pending', async () => {
    const pending: Array<() => void> = []
    const tags = [{ id: 'm', name: 'Marsh' }]
    vi.stubGlobal('fetchTags', () => new Promise(resolve => { pending.push(() => resolve(tags)) }))
    const { state, options } = setup()
    const creates = vi.spyOn(state, 'trackQuickCreate')
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    await input.setValue('Fen')
    pending.shift()!()
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Create tag "Fen"'])

    await input.setValue('Marsh')
    const create = wrapper.get('.result-item--create')
    expect(create.attributes('aria-disabled')).toBe('true')
    await create.trigger('mousedown')
    expect(creates).not.toHaveBeenCalled()

    wrapper.vm.reset()
    await nextTick()
    expect(wrapper.findAll('.result-item')).toHaveLength(0)
    await input.trigger('focus')
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Loading…'])
    for (const key of ['ArrowDown', 'Enter']) {
      input.element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    }
    await flushPromises()
    expect(state.tags.value).toEqual([])
    expect(creates).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('creates the typed tag on Enter when nothing matches, and reports it as pending until it is added', async () => {
    let finish!: (created: { entity_id: string }) => void
    const create = vi.fn(() => new Promise<{ entity_id: string }>(resolve => { finish = resolve }))
    vi.stubGlobal('fetchTags', async () => [{ id: 'm', name: 'Marsh' }])
    vi.stubGlobal('prksCreateTagDurably', create)
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get<HTMLInputElement>('#upload-tag-search')
    input.element.focus()
    await input.setValue('Fen')
    await flushPromises()
    pressEnter(input.element)
    await flushPromises()
    expect(create).toHaveBeenCalledOnce()
    const waits = state.pendingQuickCreates(state.currentOpening())
    expect(waits).toHaveLength(1)
    finish({ entity_id: 'f' })
    expect(await waits[0]).toBe(true)
    expect(state.tags.value).toEqual([{ id: 'f', name: 'Fen' }])
    wrapper.unmount()
  })

  it('ignores the answer to an earlier query that arrives after the latest one', async () => {
    const answers: Array<(tags: unknown[]) => void> = []
    vi.stubGlobal('fetchTags', () => new Promise(resolve => { answers.push(resolve) }))
    const { options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get<HTMLInputElement>('#upload-tag-search')
    await input.setValue('Fe')
    await input.setValue('Fen')
    const [earlier, latest] = answers
    latest([{ id: 'f', name: 'Fen' }])
    await flushPromises()
    earlier([])
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Fen'])
    wrapper.unmount()
  })

  it('keeps the shown tags while the next keystroke loads', async () => {
    const pending: Array<() => void> = []
    const tags = [{ id: 'm', name: 'Marsh' }, { id: 'b', name: 'Marsh birds' }]
    vi.stubGlobal('fetchTags', () => new Promise(resolve => { pending.push(() => resolve(tags)) }))
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    await input.setValue('Mar')
    expect(wrapper.text()).toContain('Loading')
    pending.shift()!()
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Marsh', 'Marsh birds', 'Create tag "Mar"'])
    await input.setValue('Marsh b')
    expect(wrapper.text()).not.toContain('Loading')
    expect(wrapper.findAll('.result-item')).toHaveLength(3)
    await nextTick()
    const enter = () => input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    enter()
    await flushPromises()
    expect(state.tags.value).toEqual([])
    pending.shift()!()
    await flushPromises()
    expect(wrapper.findAll('.result-item').map(row => row.text())).toEqual(['Marsh birds', 'Create tag "Marsh b"'])
    enter()
    expect(state.tags.value).toEqual([{ id: 'b', name: 'Marsh birds' }])
    wrapper.unmount()
  })

  it('keeps the first ArrowDown pressed while the tag list loads', async () => {
    const pending: Array<() => void> = []
    const tags = [{ id: 'm', name: 'Marsh' }, { id: 'f', name: 'Fen' }]
    vi.stubGlobal('fetchTags', () => new Promise(resolve => { pending.push(() => resolve(tags)) }))
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    const key = (name: string) => input.element.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
    await input.trigger('focus')
    expect(wrapper.text()).toContain('Loading')
    key('ArrowDown')
    pending.shift()!()
    await flushPromises()
    await nextTick()
    expect(wrapper.get('.result-item--active').text()).toBe('Marsh')
    key('Enter')
    expect(state.tags.value).toEqual([{ id: 'm', name: 'Marsh' }])
    wrapper.unmount()
  })

  it('keeps a dismissed picker closed while a tag search finishes', async () => {
    let finish!: () => void
    vi.stubGlobal('fetchTags', () => new Promise(resolve => { finish = () => resolve([]) }))
    const wrapper = mount(NewFileTags, setup().options)
    await wrapper.get('#upload-tag-search').setValue('Marsh')
    expect(wrapper.vm.close()).toBe(true)
    finish()
    await flushPromises()
    expect(wrapper.get('#upload-tag-results').classes()).toContain('hidden')
    wrapper.unmount()
  })
})

describe('New File playlist choices', () => {
  it('leads with the spelling typed and offers only a spelling no playlist has', async () => {
    vi.stubGlobal('fetchPlaylists', async () => ['Skolastika', 'Skola', 'Škola'].map(title => ({ id: title, title })))
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    const shown = async (query: string) => {
      await input.setValue(query)
      await flushPromises()
      return wrapper.findAll('.result-item').map(row => row.text())
    }
    expect(await shown('Škola')).toEqual(['Škola', 'Skola', 'Skolastika'])
    expect(await shown('skola')).toEqual(['Skola', 'Škola', 'Skolastika'])
    expect(await shown('školastika')).toEqual(['Create playlist "školastika"', 'Skolastika'])
    wrapper.unmount()
  })

  it('ranks before limiting, then reopens for browsing and clears the selection', async () => {
    const list = [
      ...Array.from({ length: 42 }, (_, i) => ({ id: String(i), title: `Field survey ${i}` })),
      { id: 's', title: 'Survey', description: 'Bird counts' },
    ]
    vi.stubGlobal('fetchPlaylists', async () => list)
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await input.setValue('Survey')
    await flushPromises()
    expect(wrapper.find('.result-item--create').exists()).toBe(false)
    expect(wrapper.get('.result-item').text()).toContain('Bird counts')
    await wrapper.get('.result-item').trigger('mousedown')
    expect(state.playlistId.value).toBe('s')
    await input.trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.result-item')).toHaveLength(40)
    expect(wrapper.get('.result-item').attributes('aria-current')).toBe('true')
    await wrapper.get('.prks-file-picker__clear').trigger('click')
    expect(state.playlistId.value).toBe('')
    expect(input.element.value).toBe('')
    expect(document.activeElement).toBe(input.element)
    wrapper.unmount()
  })

  it('folds case like other name filters and offers no create for the same title', async () => {
    vi.stubGlobal('fetchPlaylists', async () => [{ id: 'g', title: 'Große Straße' }])
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await input.trigger('focus')
    await flushPromises()
    await input.setValue('GROSSE STRASSE')
    expect(wrapper.find('.result-item--create').exists()).toBe(false)
    expect(wrapper.get('.result-item').text()).toContain('Große Straße')
    wrapper.unmount()
  })

  it('creates the typed playlist on Enter when nothing matches, and reports it as pending until it is chosen', async () => {
    let finish!: (id: string) => void
    vi.stubGlobal('fetchPlaylists', async () => [{ id: 's', title: 'Survey' }])
    vi.stubGlobal('createPlaylist', () => new Promise<string>(resolve => { finish = resolve }))
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await flushPromises()
    await input.setValue('Coast')
    pressEnter(input.element)
    const waits = state.pendingQuickCreates(state.currentOpening())
    expect(waits).toHaveLength(1)
    finish('c')
    expect(await waits[0]).toBe(true)
    expect(state.playlistId.value).toBe('c')
    await input.setValue('Sur')
    expect(state.playlistId.value).toBe('')
    wrapper.vm.close()
    expect([state.playlistId.value, input.element.value]).toEqual(['c', 'Coast'])
    wrapper.unmount()
  })

  it('names a playlist search that was left without a pick', async () => {
    vi.stubGlobal('fetchPlaylists', async () => [{ id: 's', title: 'Survey' }])
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await flushPromises()
    await input.setValue('Sur')
    input.element.blur()
    await nextTick()
    expect(wrapper.get('#work-video-playlist-error').text()).toContain('Pick a playlist')
    expect(input.attributes('aria-invalid')).toBe('true')
    await wrapper.get('.result-item:not(.result-item--create)').trigger('mousedown')
    expect(wrapper.get('#work-video-playlist-error').text()).toBe('')
    wrapper.unmount()
  })

  it('keeps a newer playlist choice when inline creation finishes', async () => {
    let finish!: (id: string) => void
    vi.stubGlobal('fetchPlaylists', async () => [{ id: 's', title: 'Survey' }])
    vi.stubGlobal('createPlaylist', () => new Promise<string>(resolve => { finish = resolve }))
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await flushPromises()
    await input.setValue('Coast')
    await wrapper.get('.result-item--create').trigger('mousedown')
    await input.setValue('Survey')
    await wrapper.get('.result-item').trigger('mousedown')
    finish('c')
    await flushPromises()
    expect(state.playlistId.value).toBe('s')
    expect(input.element.value).toBe('Survey')
    wrapper.unmount()
  })

  it('never replaces a chosen playlist that left the catalogue with another one', async () => {
    let list = [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }]
    vi.stubGlobal('fetchPlaylists', async () => list)
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await input.setValue('Beta')
    await flushPromises()
    await wrapper.get('.result-item:not(.result-item--create)').trigger('mousedown')
    expect(state.playlistId.value).toBe('b')
    list = [{ id: 'a', title: 'Alpha' }]
    await input.trigger('focus')
    await flushPromises()
    await nextTick()
    expect(wrapper.findAll('.result-item').map(row => row.text())).not.toContain('Alpha')
    input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(state.playlistId.value).not.toBe('a')
    wrapper.unmount()
  })

  it('forgets the playlist when the source changes', async () => {
    vi.stubGlobal('fetchPlaylists', async () => [{ id: 's', title: 'Survey' }])
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await flushPromises()
    await input.setValue('Sur')
    await wrapper.get('.result-item:not(.result-item--create)').trigger('mousedown')
    state.kind.value = 'pdf'
    state.playlistId.value = ''
    input.element.value = ''
    await nextTick()
    state.kind.value = 'video'
    await nextTick()
    input.element.focus()
    await input.setValue('x')
    wrapper.vm.close()
    expect([state.playlistId.value, input.element.value]).toEqual(['', 'x'])
    wrapper.unmount()
  })

  it('keeps the first ArrowDown pressed while the playlists load', async () => {
    let finish!: () => void
    vi.stubGlobal('fetchPlaylists', () => new Promise(resolve => { finish = () => resolve([{ id: 's', title: 'Survey' }, { id: 'c', title: 'Coast' }]) }))
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await input.trigger('focus')
    input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    finish()
    await flushPromises()
    await nextTick()
    expect(wrapper.get('.result-item--active').text()).toContain('Survey')
    input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(state.playlistId.value).toBe('s')
    wrapper.unmount()
  })

  it('keeps a new playlist when a read from before the create lands last', async () => {
    const reads: Array<(list: Array<{ id: string; title: string }>) => void> = []
    let finishCreate!: (id: string) => void
    vi.stubGlobal('fetchPlaylists', () => new Promise(resolve => { reads.push(resolve) }))
    const createPlaylist = vi.fn(() => new Promise<string>(resolve => { finishCreate = resolve }))
    vi.stubGlobal('createPlaylist', createPlaylist)
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await flushPromises()
    while (reads.length) reads.shift()!([])
    await flushPromises()
    await input.setValue('Coast')
    await wrapper.get('.result-item--create').trigger('mousedown')
    await input.setValue('Bay')
    await input.trigger('focus')
    expect(reads).toHaveLength(1)
    finishCreate('c')
    await flushPromises()
    reads.shift()!([])
    await flushPromises()
    await input.setValue('Coast')
    expect(wrapper.find('.result-item--create').exists()).toBe(false)
    await nextTick()
    input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(createPlaylist).toHaveBeenCalledTimes(1)
    expect(state.playlistId.value).toBe('c')
    wrapper.unmount()
  })

  it('does not create from incomplete results or reopen a closed picker', async () => {
    let finish!: () => void
    vi.stubGlobal('fetchPlaylists', () => new Promise(resolve => { finish = () => resolve([]) }))
    const { state, options } = setup()
    state.kind.value = 'video'
    const wrapper = mount(NewFilePlaylist, options)
    const input = wrapper.get<HTMLInputElement>('#work-video-playlist-search')
    input.element.focus()
    await input.setValue('New')
    expect(wrapper.find('.result-item--create').exists()).toBe(false)
    expect(wrapper.vm.close()).toBe(true)
    finish()
    await flushPromises()
    expect(wrapper.get('#work-video-playlist-results').classes()).toContain('hidden')
    wrapper.unmount()
  })
})
