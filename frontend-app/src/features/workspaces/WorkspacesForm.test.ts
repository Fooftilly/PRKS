import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkspacesForm from './WorkspacesForm.vue'
import type { PersistedWorkspace } from '../../workspace/persisted'
import type { NamedWorkspaceStore, NamedWorkspaceSummary, NamedWorkspaceWrite, SwitchDeps } from './named'

const layout: PersistedWorkspace = {
  version: 1, mode: 'tiled', mainTabId: 'tab-1', mainSplitRatio: 0.6,
  secondaryTree: { type: 'split', axis: 'top-bottom', ratio: 0.5, first: { type: 'leaf', tabId: 'tab-2' }, second: { type: 'leaf', tabId: 'tab-3' } },
  tabs: [
    { id: 'tab-1', route: '#/works/W-1', surface: 'pdf' }, { id: 'tab-2', route: '#/works/W-2', surface: 'notes' },
    { id: 'tab-3', route: '#/graph' }, { id: 'tab-4', route: '#/people' }, { id: 'tab-5', route: '#/recent' },
  ],
}

function memoryStore(): NamedWorkspaceStore & { rows: NamedWorkspaceSummary[] } {
  const rows: NamedWorkspaceSummary[] = []
  const listeners = new Set<() => void>()
  let seq = 0
  const changed = (result: NamedWorkspaceWrite): NamedWorkspaceWrite => {
    if (result.ok) listeners.forEach((fn) => fn())
    return result
  }
  const taken = (name: string, except = '') =>
    rows.some((row) => row.id !== except && row.name.toLowerCase() === name.trim().toLowerCase())
  return {
    rows,
    list: () => rows.slice().sort((a, b) => a.name.localeCompare(b.name)),
    read: async () => null,
    async saveCurrent(name) {
      if (!name.trim()) return { ok: false, error: 'name_required' }
      if (taken(name)) return { ok: false, error: 'name_taken' }
      seq += 1
      rows.forEach((row, i) => rows.splice(i, 1, { ...row, active: false }))
      rows.push({ id: `ws-test${seq}`, name: name.trim(), savedAt: 0, archived: false, active: true, locked: false, changed: false, layout })
      return changed({ ok: true, workspace: rows.at(-1)! })
    },
    updateWithCurrent: async () => changed({ ok: true }),
    async rename(id, name) {
      if (taken(name, id)) return { ok: false, error: 'name_taken' }
      const row = rows.find((r) => r.id === id)
      if (!row) return { ok: false, error: 'not_found' }
      rows.splice(rows.indexOf(row), 1, { ...row, name })
      return changed({ ok: true })
    },
    async duplicate(id, name) {
      const row = rows.find((r) => r.id === id)
      if (!row) return { ok: false, error: 'not_found' }
      seq += 1
      rows.push({ ...row, id: `ws-test${seq}`, name, active: false })
      return changed({ ok: true })
    },
    async remove(id) {
      const index = rows.findIndex((r) => r.id === id)
      if (index < 0) return { ok: false, error: 'not_found' }
      rows.splice(index, 1)
      return changed({ ok: true })
    },
    async setArchived(id, archived) {
      const row = rows.find((r) => r.id === id)
      if (!row) return { ok: false, error: 'not_found' }
      rows.splice(rows.indexOf(row), 1, { ...row, archived, active: archived ? false : row.active })
      return changed({ ok: true })
    },
    async setLocked(id, locked) {
      const row = rows.find((r) => r.id === id)
      if (!row) return { ok: false, error: 'not_found' }
      rows.splice(rows.indexOf(row), 1, { ...row, locked })
      return changed({ ok: true })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

let wrapper: VueWrapper | null = null
let store: ReturnType<typeof memoryStore>
let switchDeps: SwitchDeps
let readNamed: ReturnType<typeof vi.fn<(id: string) => Promise<null>>>

function names(): string[] {
  return Array.from(document.querySelectorAll('.prks-workspaces__name')).map((el) => el.textContent ?? '')
}

function button(label: string): HTMLButtonElement {
  const el = document.querySelector(`[aria-label="${label}"]`)
  if (!(el instanceof HTMLButtonElement)) throw new Error(`no button ${label}`)
  return el
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

async function saveAs(name: string): Promise<void> {
  const input = document.getElementById('prks-workspace-name') as HTMLInputElement
  input.value = name
  input.dispatchEvent(new Event('input'))
  await nextTick()
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await flush()
}

beforeEach(() => {
  document.body.innerHTML = '<button id="prks-workspaces-btn"></button><div id="host"></div>'
  store = memoryStore()
  readNamed = vi.fn(async (_id: string) => null)
  switchDeps = {
    read: readNamed,
    settleOwed: async () => true,
    missingRoutes: async () => [],
    apply: async () => true,
    notice: () => {},
    activeId: () => null,
    changed: () => false,
    setActive: async () => true,
  }
  wrapper = mount(WorkspacesForm, { attachTo: '#host', props: { store, switchDeps } })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  delete window.openModal
  delete window.requestModalClose
  delete window.prksPromptTextDialog
  delete window.prksConfirmDestructive
  delete window.prksConfirmDialog
})

describe('Workspaces dialog', () => {
  it('shows the empty state, then saved workspaces by name', async () => {
    expect(document.querySelector('.prks-state--empty')?.textContent).toContain('No saved workspaces yet')
    await saveAs('Thesis')
    await saveAs('Archive')
    expect(names()).toEqual(['Archive', 'Thesis'])
    expect((document.getElementById('prks-workspace-name') as HTMLInputElement).value).toBe('')
  })

  it('keeps the same labeled action order, with Update only where it does something', async () => {
    await saveAs('Reading')
    await saveAs('Thesis')
    const all = document.querySelectorAll<HTMLButtonElement>('.prks-workspaces__actions button')
    expect([...all].map((el) => el.getAttribute('aria-label')).filter((label) => label?.includes('Thesis'))).toEqual([
      'Lock Thesis', 'Rename Thesis', 'Duplicate Thesis', 'Archive Thesis', 'Delete Thesis',
    ])
    const buttons = document.querySelector('[data-workspace-id="ws-test1"]')!.querySelectorAll<HTMLButtonElement>('.prks-workspaces__actions button')
    expect(Array.from(buttons, button => button.getAttribute('aria-label'))).toEqual([
      'Update Reading with the open layout', 'Lock Reading', 'Rename Reading', 'Duplicate Reading', 'Archive Reading', 'Delete Reading',
    ])
    expect(Array.from(buttons, button => button.title)).toEqual([
      'Replace with the tabs and panes open now', 'Lock: changes are not saved while it is open', 'Rename', 'Duplicate', 'Archive', 'Delete',
    ])
  })

  it('says what each layout holds, and draws it in its proportions', async () => {
    await saveAs('Thesis')
    const row = document.querySelector('.prks-workspaces__open')!
    expect(document.getElementById(row.getAttribute('aria-describedby')!)!.textContent).toContain('PDF, notes, and graph · 2 other tabs')
    expect(row.textContent).toContain('PDF, notes, and graph · 2 other tabs · saved')
    const plan = row.querySelector('svg.prks-workspace-plan')!
    expect(plan.getAttribute('aria-hidden')).toBe('true')
    expect(plan.classList.contains('prks-workspace-plan--enter')).toBe(true)
    const panes = [...plan.querySelectorAll('.prks-workspace-plan__pane')]
    expect(panes.map((pane) => pane.getAttribute('data-sign'))).toEqual(['page', 'notes', 'graph'])
    const sizes = panes.map((pane) => pane.querySelector('rect')!).map((rect) => ['width', 'height'].map((name) => Number(rect.getAttribute(name))))
    expect(sizes[0]![0]! / sizes[1]![0]!).toBeCloseTo(1.5, 0)
    expect(sizes[0]![1]!).toBeGreaterThan(sizes[1]![1]! * 1.9)
    expect(sizes[1]).toEqual(sizes[2])
    await saveAs('Reading')
    expect(document.querySelectorAll('.prks-workspace-plan--enter')).toHaveLength(1)
  })

  it('says that changes are saved, or that the workspace is locked', async () => {
    await saveAs('Thesis')
    const row = () => document.querySelector('.prks-workspaces__open')!.textContent
    expect(row()).toContain('Changes are saved while it is open.')
    button('Lock Thesis').click()
    await flush()
    expect(row()).toContain('Locked: it opens the same way every time.')
    expect(row()).not.toContain('Changes are saved')
    button('Unlock Thesis').click()
    await flush()
    expect(button('Lock Thesis').isConnected).toBe(true)
  })

  it('goes back to the saved layout, and opens a locked workspace again by its name', async () => {
    await saveAs('Thesis')
    expect(document.querySelector('[aria-label^="Back to the saved layout"]')).toBeNull()
    Object.assign(switchDeps, { activeId: () => 'ws-test1' })
    const change = (extra: Partial<NamedWorkspaceSummary>) => { store.rows.splice(0, 1, { ...store.rows[0]!, ...extra }) }
    change({ changed: true })
    await store.rename('ws-test1', 'Thesis')
    await flush()
    button('Back to the saved layout of Thesis').click()
    await flush()
    expect(readNamed).toHaveBeenCalledTimes(1)
    change({ locked: true })
    await store.rename('ws-test1', 'Thesis')
    await flush()
    readNamed.mockClear()
    button('Open workspace Thesis').click()
    await flush()
    expect(readNamed).toHaveBeenCalledWith('ws-test1')
  })

  it('explains a refused name next to the field', async () => {
    await saveAs('Thesis')
    await saveAs('thesis')
    expect(document.getElementById('prks-workspace-name-error')?.textContent).toContain('already exists')
    await saveAs('   ')
    expect(document.getElementById('prks-workspace-name-error')?.textContent).toBe('Enter a name for the workspace.')
  })

  it('saves once while a save runs and keeps a name typed meanwhile', async () => {
    let release: () => void = () => {}
    const saveCurrent = store.saveCurrent
    const calls: string[] = []
    store.saveCurrent = async (name) => {
      calls.push(name)
      await new Promise<void>((resolve) => (release = resolve))
      return saveCurrent(name)
    }
    const input = document.getElementById('prks-workspace-name') as HTMLInputElement
    input.value = 'Alpha'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(document.getElementById('prks-workspace-save')?.getAttribute('aria-busy')).toBe('true')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    input.value = 'Beta'
    input.dispatchEvent(new Event('input'))
    await flush()
    release()
    await flush()
    expect(calls).toEqual(['Alpha'])
    expect(names()).toEqual(['Alpha'])
    expect(input.value).toBe('Beta')
    expect(document.getElementById('prks-workspace-save')?.getAttribute('aria-busy')).toBeNull()
  })

  it('never shows a failed save beside a name typed meanwhile', async () => {
    await saveAs('Thesis')
    let release: () => void = () => {}
    const saveCurrent = store.saveCurrent
    store.saveCurrent = async (name) => {
      await new Promise<void>((resolve) => (release = resolve))
      return saveCurrent(name)
    }
    const input = document.getElementById('prks-workspace-name') as HTMLInputElement
    input.value = 'thesis'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    input.value = 'Beta'
    input.dispatchEvent(new Event('input'))
    await flush()
    release()
    await flush()
    expect(document.getElementById('prks-workspace-name-error')?.textContent ?? '').toBe('')
    expect(input.value).toBe('Beta')
  })

  it('opens from the tab-strip button and the palette bridge', () => {
    const opened: string[] = []
    window.openModal = (id: string) => opened.push(id)
    document.getElementById('prks-workspaces-btn')?.click()
    window.prksOpenWorkspacesDialog?.()
    expect(opened).toEqual(['workspaces-modal', 'workspaces-modal'])
  })

  it('removes its bridges on unmount', () => {
    expect(typeof window.prksSwitchNamedWorkspace).toBe('function')
    wrapper?.unmount()
    wrapper = null
    expect(window.prksOpenWorkspacesDialog).toBeUndefined()
    expect(window.prksSwitchNamedWorkspace).toBeUndefined()
    expect(window.prksCycleNamedWorkspace).toBeUndefined()
  })

  it('marks the active workspace and names it on the tab-strip button', async () => {
    await saveAs('Thesis')
    await saveAs('Reading')
    const current = document.querySelector('[aria-current="true"]')
    expect(current?.getAttribute('aria-label')).toBe('Open workspace Reading')
    expect(document.getElementById('prks-workspaces-btn')?.getAttribute('aria-label')).toBe(
      'Saved workspaces (open: Reading)',
    )
    expect(document.querySelector('.prks-workspaces__hint')?.textContent).toContain('switch between saved workspaces')
  })

  it('finds archived layouts without opening them and opens only one unambiguous match', async () => {
    await saveAs('Thesis notes')
    await saveAs('Thesis')
    await saveAs('Sources')
    button('Archive Thesis notes').click()
    await flush()
    const input = document.getElementById('prks-workspace-filter') as HTMLInputElement
    const find = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flush()
    }
    await find('  THESIS ')
    expect(names()).toEqual(['Thesis'])
    expect(document.querySelector('details')?.open).toBe(true)
    await find('notes')
    expect(names()).toEqual([])
    expect(document.querySelector('.prks-workspaces__archived-name')?.textContent).toBe('Thesis notes')
    await find('missing')
    expect(document.querySelector('.prks-state--empty')?.textContent).toContain('No results')
    expect(readNamed).not.toHaveBeenCalled()
    document.getElementById('prks-workspace-filter-clear')!.click()
    await flush()
    expect(names()).toEqual(['Sources', 'Thesis'])
    expect(document.activeElement).toBe(input)
    await find('sources')
    expect(readNamed).toHaveBeenCalledWith('ws-test3')
  })

  it('opens Archived again for a new search after the user collapsed it', async () => {
    await saveAs('Alpha notes')
    await saveAs('Alpha')
    await saveAs('Algebra')
    button('Archive Alpha notes').click()
    await flush()
    const input = document.getElementById('prks-workspace-filter') as HTMLInputElement
    const search = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
    }
    await search('al')
    const collapsed = document.querySelector('details')!
    expect(collapsed.open).toBe(true)
    collapsed.open = false
    collapsed.dispatchEvent(new Event('toggle'))
    await search('alpha')
    expect(names()).toEqual(['Alpha'])
    expect(document.querySelector('details')?.open).toBe(true)
  })

  it('folds case and spacing the same way as other name filters', async () => {
    await saveAs('Straße notes')
    await saveAs('Sources')
    const input = document.getElementById('prks-workspace-filter') as HTMLInputElement
    input.value = '  STRASSE   NOTES '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(names()).toEqual(['Straße notes'])
  })

  it('keeps focus in the dialog when the filter or the focused row goes away', async () => {
    await saveAs('Thesis')
    await saveAs('Sources')
    const draft = document.getElementById('prks-workspace-name') as HTMLInputElement
    draft.value = 'Draft'
    draft.dispatchEvent(new Event('input'))
    const filterInput = () => document.getElementById('prks-workspace-filter') as HTMLInputElement | null
    filterInput()!.value = 'thesis'
    filterInput()!.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    window.prksPromptTextDialog = vi.fn(async () => {
      button('Rename Thesis').focus()
      return 'Chapter'
    })
    button('Rename Thesis').click()
    await flush()
    expect(names()).toEqual([])
    expect(document.activeElement).toBe(filterInput())
    filterInput()!.value = 'chapter'
    filterInput()!.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    window.prksConfirmDestructive = vi.fn(async () => {
      button('Delete Chapter').focus()
      return true
    })
    button('Delete Chapter').click()
    await flush()
    expect(document.activeElement).toBe(filterInput())
    document.getElementById('prks-workspace-filter-clear')!.click()
    await flush()
    expect(names()).toEqual(['Sources'])
    expect(filterInput()).toBeNull()
    expect(document.activeElement?.id).toBe('prks-workspace-name')
    expect(draft.value).toBe('Draft')
  })

  it('archives into a separate list and restores', async () => {
    await saveAs('Thesis')
    await saveAs('Reading')
    button('Archive Thesis').click()
    await flush()
    expect(names()).toEqual(['Reading'])
    expect(document.querySelector('.prks-workspaces__archived summary')?.textContent).toBe('Archived (1)')
    expect(document.querySelector('.prks-workspaces__archived-name')?.textContent).toBe('Thesis')
    expect(document.activeElement?.id).toBe('prks-workspace-name')
    button('Restore Thesis').click()
    await flush()
    expect(names()).toEqual(['Reading', 'Thesis'])
    expect(document.querySelector('.prks-workspaces__archived')).toBeNull()
  })

  it('says every workspace is archived rather than none saved', async () => {
    await saveAs('Thesis')
    button('Archive Thesis').click()
    await flush()
    expect(document.querySelector('.prks-state--empty')?.textContent).toContain('Every saved workspace is archived')
  })

  it('cycles on Ctrl+Alt+] outside text fields only', async () => {
    await saveAs('Thesis')
    await saveAs('Reading')
    const press = (target: EventTarget) =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', { code: 'BracketRight', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }),
      )
    press(document.getElementById('prks-workspace-name') as HTMLElement)
    await flush()
    expect(readNamed).not.toHaveBeenCalled()
    const confirm = document.createElement('div')
    confirm.setAttribute('role', 'alertdialog')
    confirm.setAttribute('aria-modal', 'true')
    const cancel = document.createElement('button')
    confirm.appendChild(cancel)
    document.body.appendChild(confirm)
    press(cancel)
    await flush()
    expect(readNamed).not.toHaveBeenCalled()
    confirm.remove()
    window.prksIsModalConfirmOpen = () => true
    press(document.body)
    await flush()
    expect(readNamed).not.toHaveBeenCalled()
    delete window.prksIsModalConfirmOpen
    press(document.body)
    await flush()
    expect(readNamed).toHaveBeenCalledWith('ws-test2')
  })

  it('renames, duplicates and deletes through the shared dialogs', async () => {
    await saveAs('Thesis')
    const prompts: string[] = []
    window.prksPromptTextDialog = vi.fn(async (opts) => {
      prompts.push(opts.defaultValue ?? '')
      return opts.title === 'Rename workspace' ? 'Chapter 3' : 'Chapter 3 draft'
    })
    button('Rename Thesis').click()
    await flush()
    expect(names()).toEqual(['Chapter 3'])
    button('Duplicate Chapter 3').click()
    await flush()
    expect(prompts).toEqual(['Thesis', 'Chapter 3 copy'])
    expect(names()).toEqual(['Chapter 3', 'Chapter 3 draft'])
    window.prksConfirmDestructive = vi.fn(async () => true)
    button('Delete Chapter 3 draft').click()
    await flush()
    expect(names()).toEqual(['Chapter 3'])
    expect(document.activeElement?.id).toBe('prks-workspace-name')
  })

  it('keeps the keyboard closed on touch screens after Archive and Delete', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }) as MediaQueryList)
    try {
      await saveAs('Thesis')
      await saveAs('Reading')
      button('Archive Thesis').click()
      await flush()
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Open workspace Reading')
      window.prksConfirmDestructive = vi.fn(async () => true)
      button('Delete Reading').click()
      await flush()
      expect(document.activeElement?.textContent).toBe('Archived (1)')
      button('Delete Thesis').click()
      await flush()
      expect(document.activeElement?.id).toBe('prks-workspace-name')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('focuses and reveals the row that takes the place of an archived row on touch screens', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }) as MediaQueryList)
    const revealed: string[] = []
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      revealed.push(this.getAttribute('aria-label') || this.textContent || '')
    }
    try {
      for (const name of ['One', 'Two', 'Three']) await saveAs(name)
      const order = names()
      button('Archive ' + order[1]).click()
      await flush()
      const label = 'Open workspace ' + order[2]
      expect(document.activeElement?.getAttribute('aria-label')).toBe(label)
      expect(revealed.at(-1)).toBe(label)
      button('Archive ' + order[2]).click()
      await flush()
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Open workspace ' + order[0])
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
      vi.unstubAllGlobals()
    }
  })

  it('updates only after confirming', async () => {
    await saveAs('Thesis')
    await saveAs('Reading')
    const update = vi.spyOn(store, 'updateWithCurrent')
    window.prksConfirmDialog = vi.fn(async () => false)
    button('Update Thesis with the open layout').click()
    await flush()
    expect(update).not.toHaveBeenCalled()
    window.prksConfirmDialog = vi.fn(async () => true)
    button('Update Thesis with the open layout').click()
    await flush()
    expect(update).toHaveBeenCalledWith('ws-test1')
  })

  it('names the workspace in Update and Delete when a cached runtime lacks their messages', async () => {
    await saveAs('South')
    await saveAs('North')
    const runtime = window.prksI18n!
    const real = runtime.t.bind(runtime)
    const spy = vi
      .spyOn(runtime, 't')
      .mockImplementation((key, params) => (/^workspaces\.(update|delete)(Confirm|Title)/.test(key) ? key : real(key, params)))
    try {
      const update = vi.fn(async (_opts: object) => false)
      window.prksConfirmDialog = update as typeof window.prksConfirmDialog
      button('Update South with the open layout').click()
      await flush()
      expect(update.mock.calls[0]?.[0]).toMatchObject({
        title: 'Update workspace?',
        message: 'Replace the layout saved as “South” with the tabs and panes open now?',
        confirmLabel: 'Update workspace',
      })
      const remove = vi.fn(async (_opts: object) => false)
      window.prksConfirmDestructive = remove as typeof window.prksConfirmDestructive
      button('Delete South').click()
      await flush()
      expect(remove.mock.calls[0]?.[0]).toMatchObject({
        title: 'Delete workspace?',
        message: 'Delete the saved workspace “South”? The tabs open now stay open.',
        confirmLabel: 'Delete workspace',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('closes the dialog and switches when a workspace is opened', async () => {
    await saveAs('Thesis')
    const closed = vi.fn(() => true)
    window.requestModalClose = closed
    button('Open workspace Thesis').click()
    await flush()
    expect(closed).toHaveBeenCalled()
    expect(readNamed).toHaveBeenCalledWith('ws-test1')
  })
})
