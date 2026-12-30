import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import PersonPortraitBox from './PersonPortraitBox.vue'
import { pastedPicture, pictureRefusal } from './picture'
import { storePortraitOfNewPerson } from './store'

const face = new File(['x'], 'face.png', { type: 'image/png' })

afterEach(() => vi.unstubAllGlobals())

function clipboard(types: string[], files: File[]): ClipboardEvent {
  return { clipboardData: { types, files } } as unknown as ClipboardEvent
}

describe('a picture for a portrait', () => {
  it('refuses other files before they are sent', () => {
    expect(pictureRefusal(face)).toBeNull()
    expect(pictureRefusal(new File(['x'], 'a.svg', { type: 'image/svg+xml' }))?.()).toContain('JPEG, PNG, WebP or GIF')
    const large = new File([], 'a.png', { type: 'image/png' })
    Object.defineProperty(large, 'size', { value: 8 * 1024 * 1024 + 1 })
    expect(pictureRefusal(large)?.()).toContain('8 MB')
  })

  it('leaves a paste that has text to the field', () => {
    expect(pastedPicture(clipboard(['Files'], [face]))).toBe(face)
    expect(pastedPicture(clipboard(['text/plain', 'Files'], [face]))).toBeNull()
  })
})

describe('the portrait box', () => {
  function box(props: { src?: string; connected?: boolean; saving?: boolean }) {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:face', revokeObjectURL: () => {} }))
    const wrapper = mount(PersonPortraitBox, {
      props: {
        inputId: 'portrait', src: '', connected: true, ...props,
        modelValue: null, 'onUpdate:modelValue': (modelValue) => wrapper.setProps({ modelValue }),
        error: '', 'onUpdate:error': (error) => wrapper.setProps({ error }),
      },
    })
    return wrapper
  }

  it('takes a dropped picture, and Remove gives it back up', async () => {
    const wrapper = box({})
    await wrapper.find('label').trigger('drop', { dataTransfer: { types: ['Files'], files: [face] } })
    expect(wrapper.props('modelValue')).toEqual({ kind: 'picture', file: face })
    expect(wrapper.find('img').attributes('src')).toBe('blob:face')
    await wrapper.find('[aria-label="Remove portrait"]').trigger('click')
    expect(wrapper.props('modelValue')).toBeNull()
  })

  it('asks to remove the portrait the person has', async () => {
    const wrapper = box({ src: '/api/persons/P/profile-image' })
    await wrapper.find('[aria-label="Remove portrait"]').trigger('click')
    expect(wrapper.props('modelValue')).toEqual({ kind: 'remove' })
    expect(wrapper.find('img').exists()).toBe(false)
  })

  it('drops a picture the browser cannot show', async () => {
    const wrapper = box({})
    ;(wrapper.vm as unknown as { take: (file: File) => void }).take(face)
    await nextTick()
    await wrapper.find('img').trigger('error')
    expect(wrapper.props('modelValue')).toBeNull()
    expect(wrapper.emitted('unreadable')).toHaveLength(1)
    expect((wrapper.props('error') as () => string)()).toContain('cannot be read')
  })

  it('takes nothing while the form is saved, so no choice is lost', async () => {
    const wrapper = box({ saving: true })
    ;(wrapper.vm as unknown as { take: (file: File) => void }).take(face)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.find('input').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).not.toContain('needs a connection')
  })

  it('takes nothing without a connection', async () => {
    const wrapper = box({ connected: false })
    await wrapper.find('label').trigger('drop', { dataTransfer: { types: ['Files'], files: [face] } })
    expect(wrapper.props('modelValue')).toBeNull()
    expect(wrapper.find('input').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('needs a connection')
  })
})

describe('the portrait of a person just created', () => {
  it('is sent when the server has the person, and not before', async () => {
    let waiting: { operation: string; entity_id: string; status: string }[] = [
      { operation: 'CREATE_PERSON', entity_id: 'P-1', status: 'pending' },
    ]
    let hear: (event: unknown) => void = () => {}
    const sent: string[] = []
    vi.stubGlobal('prksDurableOperationsOrNone', async () => waiting)
    vi.stubGlobal('prksSync', { subscribe: (listener: typeof hear) => { hear = listener; return () => {} } })
    vi.stubGlobal('fetch', async (path: string, options: { method: string }) => {
      sent.push(`${options.method} ${path}`)
      return new Response('{"id":"P-1","image_url_revision":1}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const done = storePortraitOfNewPerson('P-1', 'Cy Invented', face)
    hear({})
    await new Promise((resolve) => setTimeout(resolve))
    expect(sent).toEqual([])
    const op = waiting[0]
    waiting = []
    hear({ acknowledged: true, op })
    await done
    expect(sent).toEqual(['PUT /api/persons/P-1/portrait?base_revision=0'])
  })

  it.each([
    ['is sent when another tab heard the answer first', null, 1],
    ['is dropped when another tab heard a refusal', { code: 'REFUSED' }, 0],
  ])('%s', async (_name, answer, times) => {
    const send = vi.fn(async () => new Response('{"id":"P-1","image_url_revision":1}',
      { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('prksDurableOperationsOrNone', async () => [
      { operation: 'CREATE_PERSON', entity_id: 'P-1', status: 'acknowledged', server_result: answer },
      { operation: 'ADD_WORK_PERSON_ROLE', entity_id: 'W-1', status: 'pending' },
    ])
    vi.stubGlobal('prksSync', { subscribe: () => () => {} })
    vi.stubGlobal('fetch', send)
    await storePortraitOfNewPerson('P-1', 'Cy Invented', face)
    expect(send).toHaveBeenCalledTimes(times)
  })

  it('is dropped with a person the server refused', async () => {
    const send = vi.fn()
    vi.stubGlobal('prksDurableOperationsOrNone', async () => [{ operation: 'CREATE_PERSON', entity_id: 'P-1', status: 'conflict' }])
    vi.stubGlobal('prksSync', { subscribe: () => () => {} })
    vi.stubGlobal('fetch', send)
    await storePortraitOfNewPerson('P-1', 'Cy Invented', face)
    expect(send).not.toHaveBeenCalled()
  })
})
