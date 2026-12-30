import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import CreateFormsHost from './CreateFormsHost.vue'
import { CREATE_FORM_MODAL_IDS } from './types'
import {
  beginOpening,
  dialogsClosed,
  dismissDialogInnerLayer,
  hideDialogs,
  resetDialogsForTest,
  restoreDialog,
  showDialog,
} from '../../modal/dialogs'

interface StubWindow {
  fetchFolders?: () => Promise<Array<{ id?: string; title?: string; parent_id?: string | null }>>
  createFolder?: (title: string, description: string, options: { parent_id: string | null }) => Promise<string>
  prksGetFocusedTabContext?: () => unknown
  prksNavigate?: (hash: string) => void
  closeModals?: () => void
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  prksEnsureAllGroupsCache?: () => Promise<Array<{ id: string; name: string }>>
  prksResolvePersonGroupParent?: (parentId: string, parentName: string, selfId: null) => Promise<string>
  prksCreatePersonGroupDurably?: (body: { name: string; parent_id: string }) => Promise<{ entity_id?: string }>
  prksTakePersonGroupCreateNavigation?: () => { mode: string }
  createPlaylist?: (title: string, description: string) => Promise<string | null>
  parsePersonBirthDeathField?: (text: string) => string | null
  prksCreatePersonDurably?: (payload: { first_name: string; last_name: string }) => Promise<{ entity_id?: string }>
  prksTakePersonIndexCreateTabId?: () => string
  prksTakePlaylistIndexCreateTabId?: () => string
}

const STUB_KEYS: Array<keyof StubWindow> = [
  'fetchFolders',
  'createFolder',
  'prksGetFocusedTabContext',
  'prksNavigate',
  'closeModals',
  'prksAlertMessage',
  'prksEnsureAllGroupsCache',
  'prksResolvePersonGroupParent',
  'prksCreatePersonGroupDurably',
  'prksTakePersonGroupCreateNavigation',
  'createPlaylist',
  'parsePersonBirthDeathField',
  'prksCreatePersonDurably',
  'prksTakePersonIndexCreateTabId',
  'prksTakePlaylistIndexCreateTabId',
]

function stubs(): StubWindow {
  return window as unknown as StubWindow
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await nextTick()
    await Promise.resolve()
  }
}

/** Opens a dialog through the host and runs its opening, as openModal does. */
function show(modalId: string): HTMLElement {
  showDialog(modalId)
  beginOpening(modalId)
  const modal = document.getElementById(modalId) as HTMLElement
  expect(modal.classList.contains('hidden')).toBe(false)
  return modal
}

function hideAll(): void {
  hideDialogs()
  dialogsClosed()
}

function input(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement
}

function key(target: HTMLElement, keyName: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function type(el: HTMLInputElement, value: string): void {
  el.focus()
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('create form keyboard completion', () => {
  const mounted: Array<{ unmount: () => void }> = []

  beforeAll(async () => {
    // The shared combobox keyboard model the classic page loads before Vue.
    const nodeModule = 'node:module'
    const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
      createRequire: (url: string) => (id: string) => unknown
    }
    createRequire(import.meta.url)('../../../../frontend/js/combobox-keys.js')
  })

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    document.body.innerHTML = ''
    resetDialogsForTest()
    delete window.prksRefreshFolderModalValidation
    const w = stubs()
    for (const name of STUB_KEYS) delete w[name]
  })

  function install(): void {
    mounted.push(mount(CreateFormsHost, { attachTo: document.body }))
    // One element per dialog id: the host's own shells, no stray fixture.
    for (const id of CREATE_FORM_MODAL_IDS) expect(document.querySelectorAll(`#${id}`), id).toHaveLength(1)
  }

  it('focuses the first field of each dialog when it opens (#603, #589)', async () => {
    install()
    const first: Record<string, string> = {
      'folder-modal': 'folder-title',
      'person-modal': 'person-name',
      'group-modal': 'group-name',
      'playlist-modal': 'playlist-title',
    }
    for (const [modalId, fieldId] of Object.entries(first)) {
      show(modalId)
      await flush()
      expect(document.activeElement?.id).toBe(fieldId)
      hideAll()
    }
  })

  it('preserves scroll when restoring a covered draft and resets it on a fresh opening', () => {
    install()
    const body = show('folder-modal').querySelector('.modal-body') as HTMLElement
    type(input('folder-title'), 'Draft')
    body.scrollTop = 120
    show('playlist-modal')
    restoreDialog('folder-modal')
    expect(input('folder-title').value).toBe('Draft')
    expect(body.scrollTop).toBe(120)
    hideAll()
    show('folder-modal')
    expect(body.scrollTop).toBe(0)
  })

  it('keeps the required cue and date formats available while entering a person', () => {
    install()
    show('person-modal')
    const name = input('person-name')
    type(name, 'Fischer')
    expect(name.getAttribute('aria-required')).toBe('true')
    expect(name.labels?.[0].textContent).toContain('Last name required')
    for (const id of ['person-birth-date', 'person-death-date']) {
      const help = input(id).getAttribute('aria-describedby')
      expect(document.getElementById(help ?? '')?.textContent).toContain('dd/mm/yyyy')
    }
  })

  it('creates a folder on Enter in Title and on Ctrl+Enter in Description, not on Enter there', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => []
    const titles: string[] = []
    w.createFolder = async (title) => {
      titles.push(title)
      return `F-${titles.length}`
    }
    w.closeModals = hideAll
    w.prksNavigate = () => {}
    await window.prksRefreshFolderModalValidation?.()
    show('folder-modal')
    type(input('folder-title'), 'By Enter')
    expect(key(input('folder-title'), 'Enter').defaultPrevented).toBe(true)
    await flush()
    expect(titles).toEqual(['By Enter'])

    show('folder-modal')
    type(input('folder-title'), 'By chord')
    const description = document.getElementById('folder-description') as HTMLTextAreaElement
    key(description, 'Enter')
    key(input('folder-title'), 'Enter', { isComposing: true })
    await flush()
    expect(titles).toEqual(['By Enter'])
    key(description, 'Enter', { ctrlKey: true })
    await flush()
    expect(titles).toEqual(['By Enter', 'By chord'])
  })

  it('creates a playlist on Enter in Title', async () => {
    install()
    const w = stubs()
    const created: string[] = []
    w.createPlaylist = async (title) => {
      created.push(title)
      return 'PL-1'
    }
    w.closeModals = hideAll
    w.prksNavigate = () => {}
    w.prksTakePlaylistIndexCreateTabId = () => ''
    show('playlist-modal')
    input('playlist-title').value = 'Lectures'
    key(input('playlist-title'), 'Enter')
    await flush()
    expect(created).toEqual(['Lectures'])
  })

  it('starts the next New Folder and New Group blank after a close (#373)', async () => {
    install()
    show('folder-modal')
    input('folder-title').value = 'Old folder'
    ;(document.getElementById('folder-description') as HTMLTextAreaElement).value = 'old'
    show('group-modal')
    input('group-name').value = 'Old group'
    hideAll()
    await flush()
    expect(input('folder-title').value).toBe('')
    expect((document.getElementById('folder-description') as HTMLTextAreaElement).value).toBe('')
    expect(input('group-name').value).toBe('')
  })

  it('puts exact folder names before other title and path hits even after the row limit', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [
      { id: 'west', title: 'West' },
      { id: 'nested', title: 'Water', parent_id: 'survey' },
      ...Array.from({ length: 85 }, (_, i) => ({ id: String(i), title: `Field survey ${i}` })),
      { id: 'methods', title: 'Survey methods' },
      { id: 'survey', title: 'Survey', parent_id: 'west' },
    ]
    show('folder-modal')
    const search = input('folder-parent-search')
    type(search, ' SURVEY ')
    await flush()
    const rows = document.querySelectorAll('#folder-parent-results .result-item')
    expect(rows).toHaveLength(80)
    expect(rows[0].querySelector('strong')?.textContent).toBe('Survey')
    expect(rows[0].querySelector('.prks-parent-option__path')?.textContent).toBe('West')
    expect(rows[1].textContent).toBe('Survey methods')
    key(search, 'Enter')
    expect(input('folder-parent-id').value).toBe('survey')
  })

  it('keeps a picked parent when its field opens again and another folder has the same title', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [
      { id: 'top', title: 'Survey' },
      { id: 'west', title: 'West' },
      { id: 'survey', title: 'Survey', parent_id: 'west' },
    ]
    await window.prksRefreshFolderModalValidation?.()
    show('folder-modal')
    const search = input('folder-parent-search')
    type(search, 'Survey')
    await flush()
    key(search, 'ArrowDown')
    key(search, 'ArrowDown')
    await flush()
    key(search, 'Enter')
    await flush()
    expect(input('folder-parent-id').value).toBe('survey')
    search.blur()
    search.focus()
    search.click()
    await flush()
    const first = document.querySelector('#folder-parent-results .result-item')
    expect(first?.querySelector('.prks-parent-option__path')?.textContent).toBe('West')
    key(search, 'Enter')
    await flush()
    expect(input('folder-parent-id').value).toBe('survey')
  })

  describe('a Parent field that holds a choice', () => {
    async function openWithParent(): Promise<HTMLInputElement> {
      install()
      const w = stubs()
      w.fetchFolders = async () => [
        { id: 'mind', title: 'The hard problem' },
        { id: 'epi', title: 'Epistemology' },
      ]
      await window.prksRefreshFolderModalValidation?.()
      show('folder-modal')
      input('folder-parent-id').value = 'mind'
      const search = input('folder-parent-search')
      search.value = 'The hard problem'
      search.focus()
      await flush()
      return search
    }
    const leave = async (to: string) => {
      document.getElementById(to)?.focus()
      await new Promise((resolve) => setTimeout(resolve, 230))
    }
    const parent = () => [input('folder-parent-id').value, input('folder-parent-search').value]

    it('selects its text and lists every folder, the present one marked', async () => {
      const search = await openWithParent()
      expect([search.selectionStart, search.selectionEnd]).toEqual([0, search.value.length])
      const rows = [...document.querySelectorAll('#folder-parent-results .result-item')]
      expect(rows.map((row) => [row.textContent, row.getAttribute('aria-current')])).toEqual([['The hard problem', 'true'], ['Epistemology', null]])
    })

    it('gets the choice back on Escape, and when it is left without a pick', async () => {
      const search = await openWithParent()
      type(search, 'Epi')
      await flush()
      key(search, 'Escape')
      expect(parent()).toEqual(['mind', 'The hard problem'])
      expect([search.selectionStart, search.selectionEnd]).toEqual([0, search.value.length])
      type(search, 'Nothing like it')
      await leave('folder-description')
      expect(parent()).toEqual(['mind', 'The hard problem'])
      expect(document.getElementById('folder-parent-search-error')).toBeNull()
    })

    it('stays empty after the clear button, and when it is left empty', async () => {
      const search = await openWithParent()
      document.querySelector<HTMLElement>('#folder-modal .prks-parent-clear')?.click()
      await leave('folder-description')
      expect(parent()).toEqual(['', ''])
      type(search, 'Epi')
      await flush()
      key(search, 'Enter')
      expect(parent()).toEqual(['epi', 'Epistemology'])
      type(search, '')
      await leave('folder-description')
      expect(parent()).toEqual(['', ''])
    })

    it('refuses a typed name on Save, and never uses the held parent for it', async () => {
      const search = await openWithParent()
      type(search, 'Epi')
      await leave('save-folder-btn')
      expect(parent()).toEqual(['', 'Epi'])
      expect(document.getElementById('folder-parent-search-error')?.textContent).toContain('Pick a parent folder')
    })
  })

  it('picks a parent folder with ArrowDown and Enter, and refuses an unpicked query (#467)', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [
      { id: 'F-A', title: 'Alpha', parent_id: null },
      { id: 'F-S', title: 'Sibling', parent_id: null },
    ]
    const parents: Array<string | null> = []
    w.createFolder = async (_title, _description, options) => {
      parents.push(options.parent_id)
      return 'F-NEW'
    }
    w.closeModals = hideAll
    w.prksNavigate = () => {}
    await window.prksRefreshFolderModalValidation?.()
    show('folder-modal')
    input('folder-title').value = 'Child'
    const search = input('folder-parent-search')
    type(search, 'Sib')
    await flush()
    // A typed query is still a query: Save refuses it and says why.
    document.getElementById('save-folder-btn')?.click()
    await flush()
    expect(parents).toEqual([])
    expect(document.getElementById('folder-parent-search-error')?.textContent).toContain('Pick a parent folder')
    expect(document.activeElement?.id).toBe('folder-parent-search')

    // Enter on a typed query picks the first real match.
    type(search, 'Alp')
    await flush()
    key(search, 'Enter')
    await flush()
    expect(input('folder-parent-id').value).toBe('F-A')

    type(search, 'i')
    await flush()
    key(search, 'ArrowDown')
    await flush()
    key(search, 'Enter')
    await flush()
    expect(input('folder-parent-id').value).toBe('F-S')
    expect(search.value).toBe('Sibling')
    expect(document.getElementById('folder-parent-search-error')).toBeNull()
    document.getElementById('save-folder-btn')?.click()
    await flush()
    expect(parents).toEqual(['F-S'])
  })

  it('keeps a dismissed group list closed on load and ranks exact names ahead of partial hits', async () => {
    install()
    const w = stubs()
    type Group = { id: string; name: string; parent_id?: string }
    let finish!: (rows: Group[]) => void
    const pending = new Promise<Group[]>(resolve => { finish = resolve })
    w.prksEnsureAllGroupsCache = () => pending
    show('group-modal')
    const search = input('group-parent-search')
    type(search, 'survey')
    await flush()
    expect(document.querySelector('#group-parent-results .result-item--create')).toBeNull()
    expect(dismissDialogInnerLayer('group-modal')).toBe(true)
    finish([{ id: 'coast', name: 'Field surveys' }, { id: 's', name: 'Survey', parent_id: 'coast' }, { id: 'st', name: 'Straße' }])
    await flush()
    expect(dismissDialogInnerLayer('group-modal')).toBe(false)
    type(search, 'Survey')
    await flush()
    expect(document.querySelector('#group-parent-results .result-item--create')).toBeNull()
    expect(document.querySelector('#group-parent-results .prks-parent-option__path')?.textContent).toBe('Field surveys')
    key(search, 'Enter')
    expect(input('group-parent-id').value).toBe('s')
    await flush()
    expect(document.getElementById('group-parent-search-help')?.textContent).toBe('Choose an existing group or select “Create group” to add a new parent.')
    expect(document.getElementById('group-parent-place')?.textContent).toBe('In Field surveys')
    expect(search.getAttribute('aria-describedby')).toContain('group-parent-search-help group-parent-place')
    type(search, 'STRASSE')
    await flush()
    expect(document.querySelector('#group-parent-results .result-item--create')).toBeNull()
  })

  it('clears a nested folder, rechecks top-level duplicates and keeps the draft', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [
      { id: 'west', title: 'West' },
      { id: 's', title: 'Survey', parent_id: 'west' },
    ]
    show('folder-modal')
    await flush()
    type(input('folder-title'), 'West')
    const search = input('folder-parent-search')
    type(search, 'sur')
    await flush()
    key(search, 'Enter')
    await flush()
    expect(search.value).toBe('Survey')
    expect(document.getElementById('folder-parent-search-help')?.textContent).toBe('Leave blank for a top-level folder.')
    expect(document.getElementById('folder-parent-place')?.textContent).toBe('In West')
    expect(search.getAttribute('aria-describedby')).toBe('folder-parent-search-help folder-parent-place')
    const save = document.getElementById('save-folder-btn') as HTMLButtonElement
    expect(save.disabled).toBe(false)
    document.querySelector<HTMLButtonElement>('#folder-modal .prks-parent-clear')?.click()
    await flush()
    expect(search.value).toBe('')
    expect(input('folder-parent-id').value).toBe('')
    expect(input('folder-title').value).toBe('West')
    expect(save.disabled).toBe(true)
    expect(document.activeElement).toBe(search)
  })

  it('forgets an explicit new parent group when cleared, even if the same query is retyped', async () => {
    install()
    const w = stubs()
    w.prksEnsureAllGroupsCache = async () => []
    show('group-modal')
    await flush()
    type(input('group-name'), 'Team')
    const search = input('group-parent-search')
    type(search, 'Survey')
    await flush()
    key(search, 'Enter')
    await flush()
    document.querySelector<HTMLButtonElement>('#group-modal .prks-parent-clear')?.click()
    await flush()
    expect(search.value).toBe('')
    expect(document.activeElement).toBe(search)
    type(search, 'Survey')
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(document.getElementById('group-parent-search-error')?.textContent).toContain('Pick a parent group')
  })

  it('offers an explicit Create group row and refuses an unpicked parent query (#467)', async () => {
    install()
    const w = stubs()
    w.prksEnsureAllGroupsCache = async () => [{ id: 'G-1', name: 'Group Parent' }]
    const resolved: Array<[string, string]> = []
    w.prksResolvePersonGroupParent = async (parentId, parentName) => {
      resolved.push([parentId, parentName])
      return parentId || 'G-NEW-PARENT'
    }
    const bodies: Array<{ name: string; parent_id: string }> = []
    w.prksCreatePersonGroupDurably = async (body) => {
      bodies.push(body)
      return { entity_id: 'G-2' }
    }
    w.prksTakePersonGroupCreateNavigation = () => ({ mode: 'unscoped' })
    w.closeModals = hideAll
    w.prksNavigate = () => {}
    show('group-modal')
    await flush()
    input('group-name').value = 'Child group'
    const search = input('group-parent-search')

    type(search, 'Brand New')
    await flush()
    const createRow = document.querySelector('#group-parent-results .result-item--create')
    expect(createRow?.textContent).toBe('Create group "Brand New"')
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(bodies).toEqual([])
    expect(document.getElementById('group-parent-search-error')?.textContent).toContain('Pick a parent group')

    // Enter on a typed query picks the first real match before the Create row.
    type(search, 'Group Paren')
    await flush()
    key(search, 'Enter')
    await flush()
    expect(input('group-parent-id').value).toBe('G-1')
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(resolved.at(-1)).toEqual(['G-1', 'Group Parent'])
    expect(bodies.at(-1)?.parent_id).toBe('G-1')

    show('group-modal')
    await flush()
    input('group-name').value = 'Second child'
    type(input('group-parent-search'), 'Brand New')
    await flush()
    key(input('group-parent-search'), 'Enter')
    await flush()
    expect(input('group-parent-search').value).toBe('Brand New')
    input('group-parent-search').click()
    await flush()
    const first = document.querySelector('#group-parent-results .result-item')
    expect([first?.textContent, first?.getAttribute('aria-current')]).toEqual(['Create group "Brand New"', 'true'])
    key(input('group-parent-search'), 'Enter')
    await flush()
    expect(input('group-parent-search').value).toBe('Brand New')
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(resolved.at(-1)).toEqual(['', 'Brand New'])
    expect(bodies.at(-1)?.parent_id).toBe('G-NEW-PARENT')
  })

  it('creates a person on Enter, opens them too on Ctrl+Enter, and still requires a last name', async () => {
    install()
    const w = stubs()
    const alerts: string[] = []
    w.prksAlertMessage = async (message) => {
      alerts.push(String(message))
    }
    w.parsePersonBirthDeathField = (text) => text.trim()
    const created: string[] = []
    w.prksCreatePersonDurably = async (payload) => {
      created.push(`${payload.first_name} ${payload.last_name}`)
      return { entity_id: `P-${created.length}` }
    }
    w.prksTakePersonIndexCreateTabId = () => ''
    w.closeModals = hideAll
    const opened: string[] = []
    w.prksNavigate = (hash) => { opened.push(hash) }

    show('person-modal')
    await flush()
    key(input('person-name'), 'Enter')
    await flush()
    expect(created).toEqual([])
    expect(alerts).toEqual([])
    expect(document.activeElement).toBe(input('person-name'))
    expect(input('person-name').getAttribute('aria-invalid')).toBe('true')

    type(input('person-name'), 'Ada Lovelace')
    key(input('person-name'), 'Enter')
    await flush()
    await flush()
    expect(created).toEqual(['Ada Lovelace'])
    expect(opened).toEqual([])

    show('person-modal')
    await flush()
    type(input('person-name'), 'Grace Hopper')
    key(document.getElementById('person-about') as HTMLElement, 'Enter', { metaKey: true })
    await flush()
    await flush()
    expect(created).toEqual(['Ada Lovelace', 'Grace Hopper'])
    expect(opened).toEqual(['#/people/P-2'])
  })

  it('lets Escape close an open parent list before the dialog (#467)', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [{ id: 'F-A', title: 'Alpha', parent_id: null }]
    await window.prksRefreshFolderModalValidation?.()
    show('folder-modal')
    expect(dismissDialogInnerLayer('folder-modal')).toBe(false)
    type(input('folder-parent-search'), 'Alp')
    await flush()
    const results = document.getElementById('folder-parent-results') as HTMLElement
    expect(results.classList.contains('is-open')).toBe(true)
    expect(dismissDialogInnerLayer('folder-modal')).toBe(true)
    await flush()
    expect(results.classList.contains('is-open')).toBe(false)
    // Nothing left to close: the next Escape belongs to the dialog.
    expect(dismissDialogInnerLayer('folder-modal')).toBe(false)
  })

  it('keeps the parent list open when focus returns to the picker before the blur collapse', async () => {
    vi.useFakeTimers()
    try {
      install()
      const w = stubs()
      w.fetchFolders = async () => [{ id: 'F-A', title: 'Alpha', parent_id: null }]
      await window.prksRefreshFolderModalValidation?.()
      show('folder-modal')
      const search = input('folder-parent-search')
      type(search, 'Alp')
      await nextTick()
      search.dispatchEvent(new FocusEvent('blur'))
      search.dispatchEvent(new FocusEvent('focus'))
      vi.advanceTimersByTime(500)
      await nextTick()
      const results = document.getElementById('folder-parent-results') as HTMLElement
      expect(results.classList.contains('is-open')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
