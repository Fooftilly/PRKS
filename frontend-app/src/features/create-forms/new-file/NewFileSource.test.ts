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
    props: { focusControl: vi.fn(), onKindChanged: vi.fn(), onAutofilled: vi.fn(), onPdf: vi.fn(), onIdentifierGone: vi.fn() },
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
  it('switches between PDF and YouTube as one radio group', async () => {
    const { state, wrapper } = setup()
    const group = wrapper.get('[role="radiogroup"]')
    const radios = () => group.findAll('[role="radio"]').map(radio =>
      [radio.attributes('data-kind'), radio.attributes('aria-checked'), radio.attributes('tabindex')])
    expect(radios()).toEqual([['pdf', 'true', '0'], ['video', 'false', '-1'], ['reference', 'false', '-1'], ['paper', 'false', '-1']])
    for (const [key, kind] of [
      ['ArrowRight', 'video'], ['ArrowRight', 'reference'], ['ArrowRight', 'paper'], ['ArrowRight', 'pdf'], ['ArrowLeft', 'paper'], ['ArrowLeft', 'reference'], ['ArrowLeft', 'video'], ['ArrowLeft', 'pdf'],
      ['ArrowDown', 'video'], ['ArrowUp', 'pdf'], ['End', 'paper'], ['Home', 'pdf'], ['End', 'paper'],
    ]) {
      await group.trigger('keydown', { key })
      await nextTick()
      expect(state.kind.value, key).toBe(kind)
      expect(document.activeElement?.getAttribute('data-kind'), key).toBe(kind)
    }
    expect(radios()).toEqual([['pdf', 'false', '-1'], ['video', 'false', '-1'], ['reference', 'false', '-1'], ['paper', 'true', '0']])
  })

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

  it('says that a file and a YouTube URL are required', () => {
    const { wrapper } = setup()
    expect(wrapper.get('#work-file').attributes('aria-required')).toBe('true')
    expect(wrapper.get('#work-video-url').attributes('aria-required')).toBe('true')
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
})
