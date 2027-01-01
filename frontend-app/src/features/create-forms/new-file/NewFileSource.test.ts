import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFileSource from './NewFileSource.vue'

let unmount: (() => void) | undefined
type LookUps = ReturnType<typeof vi.fn>
const said = (title: string) => ({ title, author: '', seconds: null, picture_url: '', picture: null })

function setup() {
  const state = createNewFileState()
  document.body.innerHTML = '<div id="work-modal"></div><input id="work-pdf-source-url">'
  const wrapper = mount(NewFileSource, {
    attachTo: '#work-modal',
    props: { focusControl: vi.fn(), onKindChanged: vi.fn(), onAutofilled: vi.fn(), onPdf: vi.fn(), onArchive: vi.fn(), lookUps: vi.fn(() => 0), onIdentifierGone: vi.fn(), onIdentifier: vi.fn(), onFiles: vi.fn() },
    global: { provide: { [NEW_FILE_STATE]: state } },
  })
  unmount = () => wrapper.unmount()
  return { state, wrapper }
}

afterEach(() => {
  unmount?.()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const talks = {
  identifier: 'talks', url: 'https://archive.org/details/talks', medium: 'audio', fields: { title: 'Talks', author_text: 'Sun Tzu', year: '2006' },
  rights: 'public', lend_only: false, pages: null, picture_url: 'https://archive.org/services/img/talks', picture: null,
  pdfs: [{ name: 'a.pdf', title: '', size: 1024 }, { name: 'b.pdf', title: 'Notes', size: 5 * 1024 * 1024 }],
  recordings: [
    { url: 'https://archive.org/details/talks/a1.mp3', name: 'a1.mp3', title: 'First', seconds: 507 },
    { url: 'https://archive.org/details/talks/b%202.shn', name: 'b 2.shn', title: '', seconds: null },
  ],
}

async function chooseArchive(address: string, answer: () => Response) {
  vi.stubGlobal('fetch', async () => answer())
  const { state, wrapper } = setup()
  await wrapper.get('#work-source-address').setValue(address)
  await wrapper.get('[data-look-up-source]').trigger('click')
  await flushPromises()
  const onArchive = wrapper.props('onArchive') as unknown as ReturnType<typeof vi.fn>
  return { state, wrapper, onArchive, choices: () => wrapper.findAll<HTMLInputElement>('[name="new-file-archive-keep"]').map(({ element }) => [element.value, element.checked]) }
}

describe('an item of the Internet Archive', () => {
  const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status })

  it('says what it is, and offers the PDF, the player or only the entry', async () => {
    const { state, wrapper, onArchive, choices } = await chooseArchive('https://archive.org/details/talks', json(talks))
    expect(wrapper.get('[data-prks-archive-details]').text()).toContain('Sun Tzu · 2006 · Public domain')
    expect(choices()).toEqual([['pdf', false], ['player', true], ['entry', false]])
    expect(onArchive).toHaveBeenLastCalledWith(talks.fields)
    const recordings = wrapper.get('#new-file-archive-recording')
    expect(recordings.findAll('option').map((one) => one.text())).toEqual(['All 2 recordings', 'First · 8 min', 'b 2.shn'])
    await recordings.setValue(talks.recordings[0]!.url)
    expect(onArchive).toHaveBeenLastCalledWith({ ...talks.fields, title: 'First' })
    await wrapper.get('[value="pdf"]').setValue(true)
    expect(wrapper.find('#new-file-archive-recording').exists()).toBe(false)
    expect(onArchive).toHaveBeenLastCalledWith(talks.fields)
    await wrapper.get('[value="player"]').setValue(true)
    expect(onArchive).toHaveBeenLastCalledWith({ ...talks.fields, title: 'First' })
    await wrapper.get('[value="pdf"]').setValue(true)
    await wrapper.get('#new-file-archive-pdf').setValue('1')
    expect(state.archivePdf.value).toMatchObject({ identifier: 'talks', name: 'b.pdf' })
    expect(wrapper.get('.new-file-archive__choice--chosen').text()).toContain('5 MB')
    await wrapper.get('#upload-pdf-change-btn').trigger('click')
    expect(onArchive).toHaveBeenLastCalledWith(null)
    expect(state.archive.value).toBeNull()
  })

  it('chooses the recording that the address names', async () => {
    const { state, onArchive } = await chooseArchive('https://archive.org/details/talks/b%202.shn', json(talks))
    expect(state.recording.value).toBe(talks.recordings[1]!.url)
    expect(onArchive).toHaveBeenLastCalledWith(talks.fields)
  })

  it('takes the title of the only recording while the player is kept', async () => {
    const { wrapper, onArchive } = await chooseArchive('https://archive.org/details/talks', json({ ...talks, recordings: talks.recordings.slice(0, 1) }))
    expect(onArchive).toHaveBeenLastCalledWith({ ...talks.fields, title: 'First' })
    await wrapper.get('[name="new-file-archive-keep"][value="entry"]').setValue()
    expect(onArchive).toHaveBeenLastCalledWith(talks.fields)
  })

  it('never offers to save a book that is only lent', async () => {
    const { wrapper, choices } = await chooseArchive('https://archive.org/details/lent',
      json({ ...talks, medium: 'book', lend_only: true, pdfs: [], recordings: [] }))
    expect(choices()).toEqual([['player', true], ['entry', false]])
    expect(wrapper.text()).toContain('only lends this book')
  })

  it('keeps an entry possible when the archive does not answer, and asks again', async () => {
    let answer = json({ code: 'ARCHIVE_UNAVAILABLE' }, 502)
    const { state, wrapper, choices } = await chooseArchive('https://archive.org/details/talks', () => answer())
    expect(wrapper.get('[data-archive-problem]').text()).toContain('does not answer')
    expect([state.kind.value, state.keep.value]).toEqual(['archive', 'entry'])
    answer = json(talks)
    await wrapper.get('[data-archive-again]').trigger('click')
    await flushPromises()
    expect(choices()).toHaveLength(3)
  })

  it('names an address without a public item', async () => {
    const { wrapper } = await chooseArchive('https://archive.org/details/gone', json({ code: 'ARCHIVE_ITEM_NOT_FOUND' }, 404))
    expect(wrapper.get('[data-archive-problem]').text()).toContain('no public item')
    expect(wrapper.find('[data-archive-again]').exists()).toBe(false)
  })
})

describe('an address of a site that the Owner added', () => {
  const site = { id: 'site-1', host: 'tube.example.org', player_host: 'tube.example.org', page_forms: ['/w/{id}'], peertube: true, own_network: false, enabled: true }
  const answers = (added: unknown[]) => vi.fn(async (url: string) => new Response(JSON.stringify(
    String(url).includes('player-sites') ? { off: [], added } : { title: 'Clocks', author: 'Ada', seconds: 61, picture_url: '', picture: null }), { status: 200 }))

  async function choose(address: string, added: unknown[]) {
    const fetched = answers(added)
    vi.stubGlobal('fetch', fetched)
    const { wrapper } = setup()
    await wrapper.get('#work-source-address').setValue(address)
    await wrapper.get('[data-look-up-source]').trigger('click')
    await flushPromises()
    return { wrapper, asked: fetched.mock.calls.map(([url]) => String(url)), onArchive: wrapper.props('onArchive') as unknown as ReturnType<typeof vi.fn> }
  }

  it('says that it plays here and fills in what the site says', async () => {
    const { wrapper, onArchive } = await choose('https://tube.example.org/w/abc', [site])
    expect(wrapper.get('[data-prks-plays-here]').text()).toBe('Videos of tube.example.org play in PRKS.')
    expect(onArchive).toHaveBeenLastCalledWith({ doc_type: 'online', title: 'Clocks', author_text: 'Ada' })
    await wrapper.get('#upload-pdf-change-btn').trigger('click')
    expect(onArchive).toHaveBeenLastCalledWith(null)
  })

  it.each([
    ['what a DOI gave', (props: LookUps) => { props.mockReturnValue(1) }],
    ['the entry alone after an edit of its address', () => {
      document.querySelector<HTMLInputElement>('#work-pdf-source-url')!.value = 'https://tube.example.org/w/other'
    }],
  ])('leaves %s when the site answers after it', async (_name, change) => {
    let answer: (response: Response) => void = () => {}
    const known = answers([site])
    vi.stubGlobal('fetch', (url: string) => String(url).includes('player-sites') ? known(url) : new Promise<Response>((resolve) => { answer = resolve }))
    const { wrapper } = setup()
    await wrapper.get('#work-source-address').setValue('https://tube.example.org/w/abc')
    await wrapper.get('[data-look-up-source]').trigger('click')
    await flushPromises()
    const onArchive = wrapper.props('onArchive') as unknown as ReturnType<typeof vi.fn>
    expect(onArchive).toHaveBeenCalledTimes(1)
    change(wrapper.props('lookUps') as unknown as LookUps)
    answer(await known('details'))
    await flushPromises()
    expect(onArchive).toHaveBeenCalledTimes(1)
  })

  it.each([['another page of the site', 'https://tube.example.org/about', [site]], ['a site that is switched off', 'https://tube.example.org/w/abc', [{ ...site, enabled: false }]]] as const)(
    'asks no site about %s', async (_name, address, added) => {
      const { wrapper, asked } = await choose(address, [...added])
      expect(wrapper.find('[data-prks-plays-here]').exists()).toBe(false)
      expect(asked.some((url) => url.includes('video-details'))).toBe(false)
    })
})

describe('New File source', () => {
  it.each([
    ['file', '#upload-drop-zone', '#work-file-error'],
    ['videoUrl', '#work-video-url', '#work-video-url-error'],
  ] as const)('marks only the control of a %s error invalid', async (field, control, message) => {
    const { state, wrapper } = setup()
    state.errors[field] = 'Refused'
    await nextTick()
    expect(wrapper.findAll('[aria-invalid="true"]').map(el => el.element)).toEqual([wrapper.get(control).element])
    expect(wrapper.get(control).attributes('aria-describedby')?.split(' ')).toContain(message.slice(1))
    expect(wrapper.get(message).text()).toBe('Refused')
    expect(wrapper.get(message).attributes('role')).toBe('alert')
  })

  it('keeps only the details of the latest address', async () => {
    const answers: Array<(title: string) => void> = []
    vi.stubGlobal('fetch', () => new Promise(resolve => {
      answers.push(title => resolve(new Response(JSON.stringify(said(title)))))
    }))
    const { state, wrapper } = setup()
    const url = wrapper.get('#work-video-url')
    for (const id of ['first', 'second']) {
      await url.setValue(`https://youtube.com/watch?v=${id}`)
      await url.trigger('blur')
    }
    answers[0]!('First')
    await flushPromises()
    expect(state.videoMeta.value).toBe('asking')
    answers[1]!('Second')
    await flushPromises()
    expect(state.videoMeta.value).toEqual(said('Second'))
    expect(state.getLastPreviewUrl()).toBe('https://youtube.com/watch?v=second')
  })

  it('drops the title and channel of the last video when the address names another one', async () => {
    let answer = new Response(JSON.stringify({ ...said('Clocks'), author: 'Ada' }))
    vi.stubGlobal('fetch', async () => answer)
    const { wrapper } = setup()
    document.body.insertAdjacentHTML('beforeend', '<input id="work-title"><input id="work-video-channel">')
    const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value
    const url = wrapper.get('#work-video-url')
    await url.setValue('https://vimeo.com/12')
    await url.trigger('blur')
    await flushPromises()
    expect([value('work-title'), value('work-video-channel')]).toEqual(['Clocks', 'Ada'])
    answer = new Response('{}', { status: 502 })
    ;(document.getElementById('work-title') as HTMLInputElement).value = 'My own title'
    await url.setValue('https://vimeo.com/13')
    expect([value('work-title'), value('work-video-channel')]).toEqual(['My own title', ''])
  })

  it('shows what the site says about a video, and says so when it says nothing', async () => {
    const asked: unknown[] = []
    let answer = new Response(JSON.stringify({ ...said('Clocks'), author: 'Ada', seconds: 2460, picture: 'data:image/webp;base64,AA==' }))
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)))
      return answer
    })
    const { wrapper } = setup()
    ;(wrapper.vm as unknown as { setKind: (kind: 'video') => void }).setKind('video')
    await nextTick()
    const url = wrapper.get('#work-video-url')
    await url.setValue('https://vimeo.com/12/abcdef')
    await url.trigger('blur')
    await flushPromises()
    const chosen = wrapper.get('#upload-selected-file')
    expect(chosen.text()).toContain('Video from Vimeo. It can be played in PRKS.')
    expect(chosen.text()).toContain('Ada · 41 min')
    expect(chosen.get('img').attributes('src')).toBe('data:image/webp;base64,AA==')
    expect(wrapper.find('iframe').exists()).toBe(false)
    answer = new Response('{}', { status: 502 })
    await url.setValue('https://dai.ly/x1')
    await url.trigger('blur')
    await flushPromises()
    expect(chosen.get('[role="status"]').text()).toContain('Dailymotion gives no details.')
    expect(chosen.find('img').exists()).toBe(false)
    expect(asked).toEqual([{ url: 'https://vimeo.com/12/abcdef' }, { url: 'https://dai.ly/x1' }])
  })

  it.each(['stop', 'setKind'] as const)('drops a file whose reading ends after %s', async (later) => {
    const { state, wrapper } = setup()
    const source = wrapper.vm as unknown as { setKind: (kind: 'pdf' | null) => void, stop: () => void }
    source.setKind('pdf')
    await nextTick()
    const slow = new File(['%PDF-'], 'slow.pdf')
    let read: (bytes: ArrayBuffer) => void = () => {}
    vi.spyOn(slow, 'slice').mockReturnValue({ arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { read = resolve }) } as Blob)
    const drop = Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { files: [slow] } })
    wrapper.get('#upload-selected-file').element.dispatchEvent(drop)
    if (later === 'stop') source.stop()
    else source.setKind(null)
    read(new TextEncoder().encode('%PDF-1.7').buffer as ArrayBuffer)
    await flushPromises()
    expect(state.pdf.value).toBeNull()
  })
})

describe('a source at a library', () => {
  const url = 'https://library.example/ms-7/manifest'
  const source = {
    manifest_url: url, fields: { title: 'Book of Hours', author_text: 'Hugo', year: '1420' }, holder: 'Example Library', shelfmark: 'MS 7',
    rights_url: 'http://creativecommons.org/licenses/by-nc/4.0/', rights_note: '', homepage: 'https://library.example/ms-7', page_count: 500,
    may_keep: true, may_search: false, left_out: 2, picture: null,
  }
  const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status })

  it('shows what the library says, and what PRKS stores', async () => {
    const { state, wrapper, onArchive } = await chooseArchive(url, json(source))
    expect(state.kind.value).toBe('library')
    expect(wrapper.get('[data-prks-library-details]').text()).toContain('Hugo · 1420 · MS 7 · 500 pages · CC BY-NC 4.0')
    expect(wrapper.get('[data-library-stored]').text()).toContain('save single pages in PRKS later. 2 pages of the list have no picture')
    expect(onArchive).toHaveBeenLastCalledWith(source.fields)
    await wrapper.get('#upload-pdf-change-btn').trigger('click')
    expect([state.library.value, onArchive.mock.lastCall]).toEqual([null, [null]])
  })

  it('shows the terms of the library itself, as a link or as words', async () => {
    const own = await chooseArchive(url, json({ ...source, rights_url: 'https://library.example/terms', rights_note: 'Ask first' }))
    expect(own.wrapper.get('[data-library-terms]').attributes('href')).toBe('https://library.example/terms')
    const words = await chooseArchive(url, json({ ...source, rights_url: '', rights_note: 'Only for study' }))
    expect(words.wrapper.get('[data-prks-library-details]').text()).toContain('500 pages · Only for study')
    expect(words.wrapper.find('[data-library-terms]').exists()).toBe(false)
  })

  it('keeps an entry possible without a list of pages, and asks a silent library again', async () => {
    const several = await chooseArchive(url, json({ error: 'No', code: 'IIIF_COLLECTION' }, 422))
    expect(several.wrapper.get('[data-library-problem]').text()).toContain('several sources')
    const none = await chooseArchive(url, json({ error: 'No', code: 'IIIF_NOT_A_MANIFEST' }, 422))
    expect(none.wrapper.get('[data-library-problem]').text()).toContain('no list of pages')
    let answer = json({ error: 'No', code: 'IIIF_UNAVAILABLE' }, 502)
    const { state, wrapper } = await chooseArchive(url, () => answer())
    expect(state.library.value).toBe('silent')
    answer = json(source)
    await wrapper.get('[data-library-again]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-library-problem]').exists()).toBe(false)
  })
})
