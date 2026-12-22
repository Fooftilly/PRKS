import '../../../../frontend/js/research-links.js'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ProcessingFolderPicker from './ProcessingFolderPicker.vue'

const folders = [
  { value: 'a', label: 'Marsh', path: 'South' },
  { value: 'b', label: 'North' },
  { value: 'c', label: 'Old South' },
  { value: 'd', label: 'South bank' },
  { value: 'e', label: 'Water' },
  { value: 'f', label: 'South' },
  { value: 'g', label: 'Marsh', path: 'North' },
]
const props = { id: 'dest', value: 'g', folders, disabled: false }
const trigger = '[data-field="target_folder_id"]'
const input = '[data-processing-folder-query]'
const option = '[data-folder-option]'

describe('Processing folder destinations', () => {
  it('ranks titles ahead of parent paths and only commits a deliberate selection', async () => {
    const view = mount(ProcessingFolderPicker, { props })
    await view.get(trigger).trigger('click')
    await view.get(input).setValue('  SOUTH  ')
    expect(view.findAll(option).map(row => row.attributes('data-folder-option'))).toEqual(['f', 'd', 'c', 'a'])
    await view.get(input).trigger('keydown.enter', { isComposing: true })
    expect(view.emitted('choose')).toBeUndefined()
    await view.get(input).trigger('keydown.enter')
    expect(view.emitted('choose')).toEqual([['f']])
    expect(view.find(input).exists()).toBe(false)
  })

  it('wraps arrows in both directions and restores focus after dismissal or selection', async () => {
    const view = mount(ProcessingFolderPicker, { props, attachTo: document.body })
    try {
      const button = view.get(trigger)
      await button.trigger('click')
      await view.get(input).setValue('marsh')
      const [first, last] = view.findAll(option)
      await view.get(input).trigger('keydown.down')
      expect(document.activeElement).toBe(first!.element)
      await first!.trigger('keydown.up')
      expect(document.activeElement).toBe(last!.element)
      await last!.trigger('keydown.down')
      expect(document.activeElement).toBe(first!.element)
      await first!.trigger('keydown.esc')
      expect(document.activeElement).toBe(view.get(input).element)
      await view.get(input).trigger('keydown.esc')
      expect(document.activeElement).toBe(button.element)
      await button.trigger('click')
      await view.get(input).trigger('keydown.up')
      expect(document.activeElement).toBe(view.findAll(option).at(-1)!.element)
      await view.findAll(option).at(-1)!.trigger('click')
      expect(document.activeElement).toBe(button.element)
      expect(view.emitted('choose')).toEqual([['g']])
    } finally {
      view.unmount()
    }
  })

  it('keeps the selected folder through empty results and Escape', async () => {
    const view = mount(ProcessingFolderPicker, { props })
    await view.get(trigger).trigger('click')
    const status = view.get('[role="status"]').element
    expect(status.textContent).toBe('')
    await view.get(input).setValue('lake')
    await view.get(input).trigger('keydown.enter')
    expect(view.get('[role="status"]').element).toBe(status)
    expect(status.textContent).toBe('No results found')
    await view.get(input).trigger('keydown.esc')
    expect(view.findAll(option)).toHaveLength(7)
    expect(view.get('[aria-pressed="true"]').text()).toContain('North')
    await view.get(input).trigger('keydown.esc')
    expect(view.get(trigger).attributes('aria-expanded')).toBe('false')
    expect(view.emitted('choose')).toBeUndefined()
  })

  it('browses short lists without a search box and can clear a missing destination', async () => {
    const view = mount(ProcessingFolderPicker, { props: { ...props, folders: folders.slice(0, 2) } })
    expect(view.get(trigger).text()).toContain('Unknown folder')
    await view.get(trigger).trigger('click')
    expect(view.find(input).exists()).toBe(false)
    expect(view.findAll(option)).toHaveLength(2)
    await view.get('[data-processing-folder-clear]').trigger('click')
    expect(view.emitted('choose')).toEqual([['']])
  })

  it('closes browsing and disables every destination action while locked', async () => {
    const view = mount(ProcessingFolderPicker, { props: { ...props, recent: 'b' } })
    await view.get(trigger).trigger('click')
    await view.setProps({ disabled: true })
    expect(view.find(input).exists()).toBe(false)
    expect(view.findAll('button:enabled')).toHaveLength(0)
  })
})
