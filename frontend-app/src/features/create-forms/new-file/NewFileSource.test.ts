import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFileSource from './NewFileSource.vue'

let unmount: (() => void) | undefined
const said = (title: string) => ({ title, author: '', seconds: null, picture_url: '', picture: null })

function setup() {
  const state = createNewFileState()
  document.body.innerHTML = '<div id="work-modal"></div>'
  const wrapper = mount(NewFileSource, {
    attachTo: '#work-modal',
    props: { focusControl: vi.fn(), onKindChanged: vi.fn(), onAutofilled: vi.fn(), onPdf: vi.fn(), onIdentifierGone: vi.fn(), onIdentifier: vi.fn(), onFiles: vi.fn() },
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
