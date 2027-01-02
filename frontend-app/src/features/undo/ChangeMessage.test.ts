import '../../../../frontend/js/shortcut-letter.js'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseAnimations } from '../../motion'
import ChangeMessage from './ChangeMessage.vue'
import * as undo from './undo'

const target = window as unknown as Record<string, unknown>
const saved = vi.fn(async () => [{ op_id: 'undo' }])
let wrapper: VueWrapper
let stop: () => void

const shown = () => wrapper.find('[data-prks-role="change-message"]')
const button = () => wrapper.get<HTMLButtonElement>('[data-prks-role="change-undo"]')

function change(text = '1 file is now Paused'): Promise<void> {
  undo.showChange({ text, target: 'Paused', steps: [{ kind: 'status', id: 'A', before: 'Planned', after: 'Paused', revision: 1 }] })
  return nextTick()
}

function press(from: Element, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true, ...init })
  from.dispatchEvent(event)
  return event
}

beforeEach(() => {
  vi.useFakeTimers()
  document.body.innerHTML = '<main id="main-content"><button id="page"></button><input id="field"></main><div id="app"></div>'
  target.prksAnyModalOpen = () => false
  target.prksSync = {
    store: { asUndo: (write: () => unknown) => write(), saveWorkMetadataFields: saved },
  }
  stop = undo.registerUndo(window)
  wrapper = mount(ChangeMessage, { attachTo: '#app', global: { stubs: { teleport: true } } })
})

afterEach(() => {
  wrapper.unmount()
  stop()
  vi.useRealTimers()
  saved.mockClear()
  for (const name of ['prksAnyModalOpen', 'prksSync']) Reflect.deleteProperty(target, name)
  document.body.innerHTML = ''
})

it('says what changed for eight seconds', async () => {
  await change()
  expect(shown().text()).toContain('1 file is now Paused')
  expect(shown().get('strong').text()).toBe('Paused')
  await vi.advanceTimersByTimeAsync(7_900)
  expect(shown().exists()).toBe(true)
  await vi.advanceTimersByTimeAsync(200)
  expect(shown().exists()).toBe(false)
})

it('leads to a new record while the page stays', async () => {
  undo.showCreated('Folder Ethics created', 'Ethics', { label: 'Open folder', href: '#/folders/F-1' })
  await nextTick()
  expect(shown().get('strong').text()).toBe('Ethics')
  expect(shown().find('button').exists()).toBe(false)
  const link = shown().get('a')
  expect([link.text(), link.attributes('href')]).toEqual(['Open folder', '#/folders/F-1'])
  await link.trigger('click')
  expect(shown().exists()).toBe(false)
  undo.showMessage('Nothing was saved.')
  await nextTick()
  expect(shown().find('a').exists()).toBe(false)
})

it('stays while the pointer or the focus is on it', async () => {
  await change()
  await shown().trigger('pointerenter')
  await vi.advanceTimersByTimeAsync(20_000)
  expect(shown().exists()).toBe(true)
  button().element.focus()
  await shown().trigger('pointerleave')
  await vi.advanceTimersByTimeAsync(20_000)
  expect(shown().exists()).toBe(true)
  button().element.blur()
  await vi.advanceTimersByTimeAsync(8_100)
  expect(shown().exists()).toBe(false)
})

it('forgets the pointer when the message goes away under it', async () => {
  await change()
  await shown().trigger('pointerenter')
  undo.hideMessage()
  await nextTick()
  await change()
  await vi.advanceTimersByTimeAsync(8_100)
  expect(shown().exists()).toBe(false)
})

it('tells a screen reader each change, also with an equal text', async () => {
  const live = () => wrapper.get('[data-prks-role="change-announcement"]')
  expect(live().attributes('aria-live')).toBe('polite')
  await change()
  await vi.advanceTimersByTimeAsync(60)
  expect(live().text()).toBe('1 file is now Paused. Press Ctrl + Z to undo.')
  await change()
  expect(live().text()).toBe('')
  await vi.advanceTimersByTimeAsync(60)
  expect(live().text()).toContain('1 file is now Paused')
})

it('undoes with the button and gives the focus back', async () => {
  const page = document.getElementById('page')!
  page.focus()
  await change()
  button().element.focus()
  button().element.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(saved).toHaveBeenCalledOnce()
  expect(shown().text()).toBe('Undone: 1 file is now Paused')
  expect(document.activeElement).toBe(page)
})

it('closes with Escape and gives the focus back', async () => {
  const page = document.getElementById('page')!
  page.focus()
  await change()
  button().element.focus()
  await button().trigger('keydown', { key: 'Escape' })
  expect(shown().exists()).toBe(false)
  expect(document.activeElement).toBe(page)
})

it('takes Ctrl+Z only from the page itself', async () => {
  await change()
  const page = document.getElementById('page')!
  expect(press(document.getElementById('field')!).defaultPrevented).toBe(false)
  expect(press(page, { shiftKey: true }).defaultPrevented).toBe(false)
  target.prksAnyModalOpen = () => true
  expect(press(page).defaultPrevented).toBe(false)
  target.prksAnyModalOpen = () => false
  await vi.advanceTimersByTimeAsync(0)
  expect(saved).not.toHaveBeenCalled()

  expect(press(page).defaultPrevented).toBe(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(saved).toHaveBeenCalledOnce()
  expect(press(page).defaultPrevented).toBe(false)
})

it('takes Ctrl+Z from a keyboard with Cyrillic letters', async () => {
  await change()
  expect(press(document.getElementById('page')!, { key: 'з', code: 'KeyZ' }).defaultPrevented).toBe(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(saved).toHaveBeenCalledOnce()
})

it('keeps what changed on the screen when Undo cannot finish', async () => {
  saved.mockRejectedValueOnce(new Error('offline'))
  await change()
  button().element.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(shown().get('.change-message__text').text()).toBe('1 file is now Paused')
  expect(shown().get('[data-prks-role="change-note"]').text()).toContain('Undo is not ready offline')
  await vi.advanceTimersByTimeAsync(60)
  expect(wrapper.get('[data-prks-role="change-announcement"]').text()).toContain('Undo is not ready offline')
  button().element.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(shown().text()).toBe('Undone: 1 file is now Paused')
})

describe('files that the user finished', () => {
  const finish = async (ids: string[]) => {
    undo.showChange({ text: `${ids.length} file is now Completed`, target: 'Completed', steps: ids.map((id) => ({ kind: 'status' as const, id, before: 'Planned', after: 'Completed', revision: 1 })) })
    await vi.advanceTimersByTimeAsync(0)
  }
  const library = [
    { id: 'A', title: 'Epiphenomenal Qualia', status: 'Planned' }, { id: 'B', title: 'B', status: 'Completed' },
    { id: 'C', title: 'C', status: 'Paused' }, { id: 'D', title: 'D', status: 'Planned' },
  ]
  afterEach(() => { Reflect.deleteProperty(target, 'prksWorksWithStatus') })

  it('stand on the shelf with the numbers of the Library, and Undo takes them back', async () => {
    target.prksWorksWithStatus = async () => library
    await finish(['A'])
    expect(shown().find('.finished-book').attributes('aria-hidden')).toBe('true')
    expect(shown().get('.change-message__text').text()).toBe('FinishedEpiphenomenal Qualia is on your shelf. 2 of 4 files are read')
    await vi.advanceTimersByTimeAsync(60)
    expect(wrapper.get('[data-prks-role="change-announcement"]').text())
      .toBe('Finished. Epiphenomenal Qualia is on your shelf. 2 of 4 files are read. Press Ctrl + Z to undo.')
    button().element.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(saved).toHaveBeenCalledWith('A', { status: 'Planned' }, expect.anything())
    expect(shown().text()).toBe('Undone: 1 file is now Completed')
    expect(shown().find('.finished-book').exists()).toBe(false)

    await finish(['A', 'C'])
    expect(shown().text()).toContain('2 files are on your shelf. 3 of 4 files are read')
  })

  it('are named without numbers when this device does not know them in time', async () => {
    target.prksWorksWithStatus = () => new Promise(() => {})
    await finish(['A'])
    expect(shown().text()).toContain('Finished1 file is now Completed')
    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.get('[data-prks-role="change-announcement"]').text()).toBe('')
    await vi.advanceTimersByTimeAsync(200)
    expect(wrapper.get('[data-prks-role="change-announcement"]').text()).toContain('1 file is now Completed')
  })

  it('are named without numbers when the held list of files misses one of them', async () => {
    target.prksWorksWithStatus = async () => library
    await finish(['A', 'new'])
    expect(shown().get('.change-message__text').text()).toBe('Finished2 file is now Completed')
  })

  it('show the start of a very long title', async () => {
    target.prksWorksWithStatus = async () => [{ id: 'A', title: 'word '.repeat(10_000), status: 'Planned' }]
    await finish(['A'])
    const title = /^Finished([word ]+)… is on your shelf\. 1 of 1 file is read/.exec(shown().text())![1]!
    expect(title.length).toBeGreaterThan(60)
    expect(title.length).toBeLessThan(100)
  })

  it('take the place of the message before them at once, with nothing said of the old change', async () => {
    let tell = (_files: unknown) => {}
    target.prksWorksWithStatus = () => new Promise((resolve) => { tell = resolve })
    await change()
    await finish(['A'])
    expect(shown().text()).toContain('1 file is now Completed')
    await vi.advanceTimersByTimeAsync(100)
    expect(wrapper.get('[data-prks-role="change-announcement"]').text()).toBe('')
    tell(library)
    await vi.advanceTimersByTimeAsync(60)
    expect(wrapper.get('[data-prks-role="change-announcement"]').text()).toContain('Epiphenomenal Qualia is on your shelf')
  })

  it('leave the focus on Undo', async () => {
    target.prksWorksWithStatus = async () => library
    wrapper.unmount()
    // The stub of the teleport makes its elements again on each change.
    wrapper = mount(ChangeMessage, { attachTo: '#app' })
    await change()
    const focused = document.querySelector<HTMLElement>('[data-prks-role="change-undo"]')!
    focused.focus()
    await finish(['A'])
    expect(document.body.textContent).toContain('Epiphenomenal Qualia is on your shelf')
    expect(document.activeElement).toBe(focused)
  })

  it('keep what was said while the undo before them ran', async () => {
    target.prksWorksWithStatus = async () => library
    let write = (_rows: unknown) => {}
    saved.mockImplementationOnce(() => new Promise((resolve) => { write = resolve as typeof write }))
    await change()
    button().element.click()
    await vi.advanceTimersByTimeAsync(0)
    await finish(['A'])
    undo.showMessage('The folder was not saved.')
    write([{ op_id: 'undo' }])
    await vi.advanceTimersByTimeAsync(60)
    expect(shown().text()).toContain('Epiphenomenal Qualia is on your shelf')
    expect(shown().get('[data-prks-role="change-note"]').text()).toBe('The folder was not saved.')
  })

  it('do not come back after the user closed the message', async () => {
    let tell = (_files: unknown) => {}
    target.prksWorksWithStatus = () => new Promise((resolve) => { tell = resolve })
    await finish(['A'])
    undo.hideMessage()
    tell(library)
    await vi.advanceTimersByTimeAsync(60)
    expect(shown().exists()).toBe(false)
    expect(wrapper.get('[data-prks-role="change-announcement"]').text()).toBe('')
  })

  it('are not on the shelf again while an undo runs', async () => {
    let [tell, write] = [(_files: unknown) => {}, (_rows: unknown) => {}]
    target.prksWorksWithStatus = () => new Promise((resolve) => { tell = resolve })
    saved.mockImplementationOnce(() => new Promise((resolve) => { write = resolve as typeof write }))
    await finish(['A'])
    button().element.click()
    await vi.advanceTimersByTimeAsync(0)
    tell(library)
    await vi.advanceTimersByTimeAsync(60)
    expect(shown().text()).not.toContain('on your shelf')
    write([{ op_id: 'undo' }])
    await vi.advanceTimersByTimeAsync(60)
    expect(shown().text()).toBe('Undone: 1 file is now Completed')
  })

  it('drop the book once, also when animations come back', async () => {
    await finish(['A'])
    const still = () => shown().get('.finished-book').classes('is-still')
    expect(still()).toBe(false)
    chooseAnimations('reduced')
    await nextTick()
    expect(still()).toBe(true)
    chooseAnimations('on')
    await nextTick()
    expect(still()).toBe(true)
    chooseAnimations('system')
  })

  it('do not replace a newer message', async () => {
    target.prksWorksWithStatus = () => new Promise(() => {})
    await finish(['A'])
    await change()
    await vi.advanceTimersByTimeAsync(600)
    expect(shown().text()).toContain('1 file is now Paused')
  })
})
