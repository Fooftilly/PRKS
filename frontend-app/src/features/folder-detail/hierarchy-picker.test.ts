import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import researchLinks from '../../../../frontend/js/research-links.js?raw'
import picker from '../../../../frontend/js/folder-hierarchy-nav.js?raw'

afterEach(() => document.body.replaceChildren())

const folders = [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }]

async function mountPicker() {
  // The classic module binds document listeners for its lifetime. Give each
  // scenario an isolated document and two real trigger elements.
  const frame = document.createElement('iframe')
  document.body.appendChild(frame)
  const win = frame.contentWindow as Window & typeof globalThis
  const doc = win.document
  const read = vi.fn(async () => ({ source: 'online', value: folders }))
  const project = vi.fn(async () => folders)
  let notify = () => {}
  let revision = 0
  Object.assign(win, {
    prksI18n: { t: (key: string) => key },
    prksCompareNames: window.prksCompareNames,
    prksOfflineListFetch: read,
    prksEffectiveFolderRows: project,
    prksSync: {
      subscribe: (callback: () => void) => { notify = callback },
      store: {
        listOperations: async () => revision ? [
          { entity_type: 'folder', operation: 'SET_FOLDER_FIELD', sequence: revision },
        ] : [],
      },
    },
  })
  win.HTMLElement.prototype.scrollIntoView = () => {}
  win.eval(researchLinks)
  win.eval(picker)
  const buttons = folders.map(folder => {
    const host = doc.createElement('div')
    const button = doc.createElement('button')
    button.className = 'prks-folder-nav__trigger'
    host.appendChild(button)
    doc.body.appendChild(host)
    win.prksMountFolderHierarchyNav?.({ tabId: folder.id }, folder, host)
    return button
  })
  await flushPromises()
  const field = () => doc.querySelector<HTMLInputElement>('#prks-folder-nav-filter')
  return {
    buttons, read, project, doc, field,
    changeFolder: () => { revision += 1; notify() },
  }
}

describe('Browse hierarchy ownership', () => {
  it('keeps the focused search field and selection when folder data refreshes', async () => {
    const { buttons, doc, field, changeFolder, project } = await mountPicker()
    buttons[0].click()
    await flushPromises()
    const input = field()!
    input.value = 'al'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    input.setSelectionRange(0, 1)
    project.mockResolvedValue([{ id: 'a', title: 'Alpine' }])
    changeFolder()
    await flushPromises()
    expect(doc.querySelector('#prks-folder-nav-listbox')?.textContent).toContain('Alpine')
    expect(field()).toBe(input)
    expect(doc.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 1])
  })

  it('ignores a delayed open after another pane has opened the picker', async () => {
    const { buttons, project, field, doc } = await mountPicker()
    let release!: (rows: typeof folders) => void
    project.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    buttons[0].click()
    buttons[1].click()
    await flushPromises()
    const active = field()
    expect(active).toBeTruthy()
    release(folders)
    await flushPromises()
    expect(field()).toBe(active)
    expect(doc.activeElement).toBe(active)
    expect(buttons[1].getAttribute('aria-expanded')).toBe('true')
  })

  it('discards a late retry from a previous opening of the same pane', async () => {
    const { buttons, doc, changeFolder, read, field } = await mountPicker()
    buttons[0].click()
    await flushPromises()
    read.mockRejectedValueOnce(new Error('offline'))
    changeFolder()
    await flushPromises()
    let release!: (result: { source: string; value: typeof folders }) => void
    read.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    doc.querySelector<HTMLButtonElement>('#prks-folder-nav-opt-retry')!.click()
    buttons[0].click()
    buttons[0].click()
    await flushPromises()
    const active = field()
    expect(active).toBeTruthy()
    release({ source: 'online', value: [] })
    await flushPromises()
    expect(field()).toBe(active)
    expect(doc.activeElement).toBe(active)
  })
})
