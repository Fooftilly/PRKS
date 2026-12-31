import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFileSource from './NewFileSource.vue'

let unmount: (() => void) | undefined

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

  it('keeps only the details of the latest YouTube URL', async () => {
    const answers: Array<(title: string) => void> = []
    vi.stubGlobal('prksExtractYoutubeVideoId', (url: string) => url.split('v=')[1])
    vi.stubGlobal('fetch', () => new Promise(resolve => {
      answers.push(title => resolve(new Response(JSON.stringify({ title }))))
    }))
    const { state, wrapper } = setup()
    const url = wrapper.get('#work-video-url')
    for (const id of ['first', 'second']) {
      await url.setValue(`https://youtube.com/watch?v=${id}`)
      await url.trigger('blur')
    }
    answers[0]('First')
    await flushPromises()
    expect(state.getVideoMeta()).toBeNull()
    answers[1]('Second')
    await flushPromises()
    expect(state.getVideoMeta()).toEqual({ title: 'Second' })
    expect(state.getLastPreviewUrl()).toBe('https://youtube.com/watch?v=second')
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
