import '../../../../frontend/js/research-links.js'
import { mount } from '@vue/test-utils'
import { beforeAll, describe, expect, it } from 'vitest'
import { closeTopLayer, topLayer } from '../../app-shell/top-layer'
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

beforeAll(async () => {
  const nodeModule = 'node:module'
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire: (url: string) => (id: string) => unknown
  }
  createRequire(import.meta.url)('../../../../frontend/js/combobox-keys.js')
})

describe('Processing folder destinations', () => {
  it('ranks titles ahead of parent paths and only commits a deliberate selection', async () => {
    const view = mount(ProcessingFolderPicker, { props })
    await view.get(trigger).trigger('click')
    await view.get(input).setValue('  SOUTH  ')
    expect(view.findAll(option).map(row => row.attributes('data-folder-option'))).toEqual(['f', 'd', 'c', 'a'])
    await view.get(input).trigger('keydown', { key: 'Enter', isComposing: true })
    expect(view.emitted('choose')).toBeUndefined()
    await view.get(input).trigger('keydown', { key: 'Enter' })
    expect(view.emitted('choose')).toEqual([['f']])
    expect(view.find(input).exists()).toBe(false)
  })

  it('searches with the shared combobox keys and returns focus to the folder button', async () => {
    const view = mount(ProcessingFolderPicker, { props, attachTo: document.body })
    try {
      const button = view.get(trigger)
      await button.trigger('click')
      const find = view.get(input)
      expect(find.attributes('role')).toBe('combobox')
      await find.setValue('marsh')
      const active = () => document.getElementById(find.attributes('aria-activedescendant') ?? '')?.getAttribute('data-folder-option')
      const [first, last] = view.findAll(option).map(row => row.attributes('data-folder-option'))
      await find.trigger('keydown', { key: 'ArrowDown' })
      expect(active()).toBe(first)
      await find.trigger('keydown', { key: 'ArrowDown' })
      expect(active()).toBe(last)
      await find.trigger('keydown', { key: 'ArrowDown' })
      expect(active()).toBe(first)
      await find.trigger('keydown', { key: 'ArrowUp' })
      expect(active()).toBe(last)
      expect(document.activeElement).toBe(find.element)
      await find.trigger('keydown', { key: 'Escape' })
      expect(view.find(input).exists()).toBe(false)
      expect(document.activeElement).toBe(button.element)
      await button.trigger('click')
      await view.get(input).trigger('keydown', { key: 'ArrowUp' })
      await view.get(input).trigger('keydown', { key: 'Enter' })
      expect(view.emitted('choose')).toEqual([['g']])
      expect(document.activeElement).toBe(button.element)
    } finally {
      view.unmount()
    }
  })

  it('closes with the Back of the browser, with and without the focus in its search', async () => {
    const view = mount(ProcessingFolderPicker, { props, attachTo: document.body })
    try {
      for (const leave of [false, true]) {
        await view.get(trigger).trigger('click')
        if (leave) (document.activeElement as HTMLElement).blur()
        closeTopLayer()
        await view.vm.$nextTick()
        expect(view.find(input).exists()).toBe(false)
        expect(topLayer()).toBeNull()
      }
    } finally {
      view.unmount()
    }
  })

  it('picks only with the primary button and keeps focus in the search', async () => {
    const view = mount(ProcessingFolderPicker, { props, attachTo: document.body })
    try {
      await view.get(trigger).trigger('click')
      const row = view.get('[data-folder-option="b"]')
      const secondary = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })
      row.element.dispatchEvent(secondary)
      expect(secondary.defaultPrevented).toBe(true)
      expect(view.emitted('choose')).toBeUndefined()
      expect(row.attributes('aria-current')).toBeUndefined()
      expect(view.get('[aria-current="true"]').attributes('data-folder-option')).toBe('g')
      await row.trigger('mousedown', { button: 0 })
      expect(view.emitted('choose')).toEqual([['b']])
    } finally {
      view.unmount()
    }
  })

  it('keeps the selected folder through empty results and closes on the first Escape', async () => {
    const view = mount(ProcessingFolderPicker, { props })
    await view.get(trigger).trigger('click')
    const status = view.get('[role="status"]').element
    expect(status.textContent).toBe('')
    await view.get(input).setValue('lake')
    await view.get(input).trigger('keydown', { key: 'Enter' })
    expect(view.get('[role="status"]').element).toBe(status)
    expect(status.textContent).toBe('No results found')
    await view.get(input).trigger('keydown', { key: 'Escape' })
    expect(view.get(trigger).attributes('aria-expanded')).toBe('false')
    expect(view.get(trigger).text()).toContain('North')
    expect(view.emitted('choose')).toBeUndefined()
  })

  it('wraps arrows through a short list and Escape returns to the folder button', async () => {
    const view = mount(ProcessingFolderPicker, { props: { ...props, folders: folders.slice(0, 3) }, attachTo: document.body })
    try {
      const button = view.get(trigger)
      await button.trigger('click')
      const [first, , last] = view.findAll(option)
      expect(document.activeElement).toBe(first!.element)
      await first!.trigger('keydown.up')
      expect(document.activeElement).toBe(last!.element)
      await last!.trigger('keydown.down')
      expect(document.activeElement).toBe(first!.element)
      await first!.trigger('keydown.esc')
      expect(view.find(option).exists()).toBe(false)
      expect(document.activeElement).toBe(button.element)
    } finally {
      view.unmount()
    }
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
