import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { hideMessage, message } from '../undo/undo'
import CreateFormsHost from './CreateFormsHost.vue'
import localStoreSource from '../../../../frontend/js/local-store.js?raw'
import uiSource from '../../../../frontend/js/ui.js?raw'
import { CREATE_FORM_MODAL_IDS } from './types'
import {
  beginOpening,
  dismissDialogInnerLayer,
  hideDialogs,
  isDialogDirty,
  ownsDialog,
  resetDialogsForTest,
  showDialog,
} from '../../modal/dialogs'

interface StubWindow {
  prksConfirmCreateAnotherPerson?: (name: string) => Promise<boolean>
  fetchFolders?: () => Promise<Array<{ id?: string; title?: string; parent_id?: string | null }>>
  prksFolderRowLabeler?: (all: unknown[]) => (folder: { title?: string }) => string
  createFolder?: (title: string, description: string, options: { parent_id: string | null }) => Promise<string>
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  prksOfflineWasGuardRefusal?: (error: unknown) => boolean
  prksGetFocusedTabContext?: () => { tabId?: string; route?: { name?: string } } | null
  prksNavigate?: (hash: string, options?: { replace?: boolean; tabId?: string }) => void
  closeModals?: () => void
  parsePersonBirthDeathField?: (text: string) => string | null
  prksCreatePersonDurably?: (payload: { last_name: string; first_name: string }) => Promise<{ entity_id?: string }>
  prksTakePersonIndexCreateTabId?: () => string
  syncPersonAliasesFromNames?: () => void
  prksEnsureAllGroupsCache?: () => Promise<Array<{ id: string; name: string }>>
  prksResolvePersonGroupParent?: (parentId: string, parentName: string, selfId: null) => Promise<string>
  prksCreatePersonGroupDurably?: (body: { name: string }) => Promise<{ entity_id?: string }>
  prksTakePersonGroupCreateNavigation?: () => { mode: string; tabId?: string }
  createPlaylist?: (title: string, description: string) => Promise<string | null>
  prksTakePlaylistIndexCreateTabId?: () => string
  __prksPendingPlaylistAttach?: { workId?: string; tabId?: string; generation?: number } | null
  prksCapturedWorkPanelStill?: (pending: { workId?: string } | null | undefined) => boolean
  addWorkToPlaylist?: (playlistId: string, workId: string, still: () => boolean) => Promise<unknown>
  prksServerRuleRefusal?: (operation: string, payload: Record<string, unknown>) => string | null
}

function stubs(): StubWindow {
  return window as unknown as StubWindow
}

/** Opens a dialog through the host, as openModal does: a new opening. */
/** Shows a dialog and runs its form's opening, as openModal does. */
function open(modal: HTMLElement | null): void {
  if (!modal) return
  showDialog(modal.id)
  beginOpening(modal.id)
}

async function flush(): Promise<void> {
  await nextTick()
  await Promise.resolve()
  await Promise.resolve()
}

describe('create form host', () => {
  const mounted: Array<{ unmount: () => void }> = []

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    document.body.innerHTML = ''
    resetDialogsForTest()
    delete window.prksRefreshFolderModalValidation
    const w = stubs()
    delete w.fetchFolders
    delete w.prksFolderRowLabeler
    delete w.createFolder
    delete w.prksAlertMessage
    delete w.prksGetFocusedTabContext
    delete w.prksNavigate
    delete w.closeModals
    delete w.parsePersonBirthDeathField
    delete w.prksCreatePersonDurably
    delete w.prksTakePersonIndexCreateTabId
    delete w.syncPersonAliasesFromNames
    delete w.prksEnsureAllGroupsCache
    delete w.prksResolvePersonGroupParent
    delete w.prksCreatePersonGroupDurably
    delete w.prksTakePersonGroupCreateNavigation
    delete w.createPlaylist
    delete w.prksTakePlaylistIndexCreateTabId
    delete w.__prksPendingPlaylistAttach
    delete w.prksCapturedWorkPanelStill
    delete w.addWorkToPlaylist
    delete w.prksServerRuleRefusal
  })

  function install(): void {
    mounted.push(mount(CreateFormsHost, { attachTo: document.body }))
    // One element per dialog id: the host's own shells, no stray fixture.
    for (const id of CREATE_FORM_MODAL_IDS) expect(document.querySelectorAll(`#${id}`), id).toHaveLength(1)
  }

  it('renders each form inside its own dialog shell with the classic field ids', () => {
    install()
    expect(document.querySelector('#folder-modal #folder-title')).not.toBeNull()
    expect(document.querySelector('#folder-modal #save-folder-btn')).not.toBeNull()
    expect(document.querySelector('#person-modal #person-name')).not.toBeNull()
    expect(document.querySelector('#person-modal #save-person-btn')).not.toBeNull()
    expect(document.querySelector('#group-modal #group-name')).not.toBeNull()
    expect(document.querySelector('#group-modal #save-group-btn')).not.toBeNull()
    expect(document.querySelector('#playlist-modal #playlist-title')).not.toBeNull()
    expect(document.querySelector('#playlist-modal #save-playlist-btn')).not.toBeNull()
    // New File: the body lands in the dialog body and Create File in its
    // sticky footer.
    const workBody = document.querySelector('#work-modal > .modal-body.modal-body--scroll')
    expect(workBody?.querySelector(':scope > .upload-grid.form-pane')).not.toBeNull()
    for (const id of ['upload-drop-zone', 'work-source-kind', 'work-title', 'work-folder-search', 'work-doc-type',
      'upload-person-search', 'upload-tag-search', 'work-abstract']) {
      expect(workBody?.querySelector(`#${id}`), id).not.toBeNull()
    }
    expect(document.querySelectorAll('#save-work-btn')).toHaveLength(1)
    expect(document.querySelector('#work-modal-footer #save-work-btn')).not.toBeNull()
    expect(document.querySelector('#work-modal-footer #work-modal-cancel')).not.toBeNull()
    expect(document.querySelector('#work-modal-footer #upload-status-msg')).not.toBeNull()
    // No error region until there is an error to describe the Title with.
    expect(document.querySelector('#playlist-modal #playlist-title-error')).toBeNull()
  })

  it('owns the Saved View dialog: body and title are its shell\'s, focus starts on Name', async () => {
    install()
    await nextTick()
    expect(ownsDialog('saved-view-modal')).toBe(true)
    expect(document.querySelector('#saved-view-modal .modal-body #saved-view-name')).not.toBeNull()
    expect(document.querySelector('#saved-view-modal-footer #save-saved-view-btn')).not.toBeNull()
    expect(document.getElementById('saved-view-modal-title')?.textContent).toBe('Save View')
    open(document.getElementById('saved-view-modal'))
    await flush()
    expect(document.activeElement?.id).toBe('saved-view-name')
    expect(dismissDialogInnerLayer('saved-view-modal')).toBe(false)
  })

  it.each([
    ['work-modal', 'New File', 'Create File'],
    ['folder-modal', 'New Folder', 'Create Folder'],
    ['playlist-modal', 'New Playlist', 'Create Playlist'],
    ['person-modal', 'New Person', 'Create & open'],
    ['group-modal', 'New Group', 'Create Group'],
    ['saved-view-modal', 'Save View', 'Save View'],
    ['role-modal', 'Link Person to Work', 'Create Link'],
  ])('ends %s with Cancel and its one main button', async (id, title, save) => {
    install()
    await nextTick()
    const dialog = document.getElementById(id)!
    expect(dialog.querySelector('.modal-header h3')?.textContent).toBe(title)
    const buttons = [...dialog.querySelectorAll(':scope > .modal-footer button')]
    const others = id === 'person-modal' ? ['Create'] : []
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['Cancel', ...others, save])
    expect([...dialog.querySelectorAll('.prks-btn--primary')]).toEqual([buttons.at(-1)])
    const close = vi.fn(() => true)
    vi.stubGlobal('requestModalClose', close)
    onTestFinished(() => { vi.unstubAllGlobals() })
    ;(buttons[0] as HTMLButtonElement).click()
    expect(close).toHaveBeenCalledOnce()
  })

  it('marks what a dialog needs in one way', async () => {
    install()
    await nextTick()
    const marked = [...document.querySelectorAll('.modal label')]
      .filter((label) => label.querySelector('.prks-field__required'))
      .map((label) => label.getAttribute('for')!)
    expect(marked.sort()).toEqual(['group-name', 'person-lname', 'person-name', 'playlist-title', 'role-person-search', 'role-work-search',
      'saved-view-name', 'work-folder-search'])
    for (const id of marked) expect(document.getElementById(id)?.getAttribute('aria-required'), id).toBe('true')
  })

  it('tracks a dirty folder draft from the view and blocks a duplicate title', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [{ id: 'f1', title: 'Notes', parent_id: '' }]
    w.prksFolderRowLabeler = () => (folder) => String(folder.title || '')
    const modal = document.getElementById('folder-modal')
    // The opening loads the folders and takes the baseline.
    open(modal)
    await flush()
    expect(isDialogDirty('folder-modal')).toBe(false)
    const title = document.getElementById('folder-title') as HTMLInputElement
    title.value = 'Notes'
    title.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(isDialogDirty('folder-modal')).toBe(true)
    expect(document.getElementById('folder-title-error')?.textContent).toContain('already exists')
    const button = document.getElementById('save-folder-btn') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(title.getAttribute('aria-invalid')).toBe('true')
  })

  it('opens New Folder without an error beside an existing "Untitled Folder", and a blank title gets a free name (#602)', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => [{ id: 'f1', title: 'Untitled Folder', parent_id: '' }]
    const created: string[] = []
    w.createFolder = async (title: string) => { created.push(title); return 'f2' }
    open(document.getElementById('folder-modal'))
    await flush()
    const button = document.getElementById('save-folder-btn') as HTMLButtonElement
    expect(document.getElementById('folder-title-error')).toBeNull()
    expect(button.disabled).toBe(false)
    expect(document.getElementById('folder-title-help')?.textContent).toContain('Untitled Folder 2')
    button.click()
    await flush()
    expect(created).toEqual(['Untitled Folder 2'])
  })

  it('shows the server limits at the field, before anything is created (#370)', async () => {
    install()
    // The durable store's own rule: the same message it would refuse with.
    new Function(localStoreSource)()
    const w = stubs()
    expect(typeof w.prksServerRuleRefusal).toBe('function')
    const alerts: string[] = []
    w.prksAlertMessage = async (message) => {
      alerts.push(String(message))
    }
    const input = (id: string, value: string) => {
      const field = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const tooLongName = 'This name is too long. Make it shorter.'
    const tooLongText = 'This text is too long. Make it shorter.'

    w.fetchFolders = async () => []
    let folders = 0
    w.createFolder = async () => {
      folders += 1
      return 'F-1'
    }
    open(document.getElementById('folder-modal'))
    await flush()
    // 101 two-byte letters: under 200 characters, over 200 bytes.
    input('folder-title', '\u0436'.repeat(101))
    await nextTick()
    expect(document.getElementById('folder-title-error')?.textContent).toContain(tooLongName)
    const folderSave = document.getElementById('save-folder-btn') as HTMLButtonElement
    expect(folderSave.disabled).toBe(true)
    input('folder-title', '\u0436'.repeat(100))
    input('folder-description', 'x'.repeat(4001))
    await nextTick()
    expect(document.getElementById('folder-title-error')).toBeNull()
    expect(document.getElementById('folder-description-error')?.textContent).toContain(tooLongText)
    expect(folderSave.disabled).toBe(true)
    folderSave.click()
    await flush()
    expect(folders).toBe(0)

    w.prksEnsureAllGroupsCache = async () => []
    let groups = 0
    w.prksCreatePersonGroupDurably = async () => {
      groups += 1
      return { entity_id: 'G-1' }
    }
    open(document.getElementById('group-modal'))
    input('group-name', '\u65e5'.repeat(67))
    await nextTick()
    expect(document.getElementById('group-name-error')?.textContent).toContain(tooLongName)
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(groups).toBe(0)
    expect(document.activeElement?.id).toBe('group-name')

    let playlists = 0
    w.createPlaylist = async () => {
      playlists += 1
      return 'PL-1'
    }
    open(document.getElementById('playlist-modal'))
    input('playlist-title', 'Lectures')
    input('playlist-description', '\u00e9'.repeat(2001))
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(document.getElementById('playlist-description-error')?.textContent).toContain(tooLongText)
    expect(playlists).toBe(0)

    w.parsePersonBirthDeathField = () => ''
    let persons = 0
    w.prksCreatePersonDurably = async () => {
      persons += 1
      return { entity_id: 'P-1' }
    }
    open(document.getElementById('person-modal'))
    await flush()
    input('person-name', 'Synthetic')
    const portrait = document.getElementById('person-image-url') as HTMLInputElement
    const links = portrait.closest('details')!
    expect(links.open).toBe(false)
    const summary = links.querySelector('summary')!
    expect(summary.textContent?.trim()).toContain('More fields')
    links.open = true
    input('person-image-url', 'javascript:alert(1)')
    links.open = false
    await nextTick()
    expect(summary.textContent).toContain('1 set')
    expect(document.getElementById('person-image-url-error')?.textContent).toContain('starts with https://')
    document.getElementById('save-person-btn')?.click()
    await flush()
    expect(persons).toBe(0)
    expect(alerts).toEqual([])
    expect(links.open).toBe(true)
    expect(document.activeElement).toBe(portrait)
    open(document.getElementById('person-modal'))
    expect(links.open).toBe(false)
    expect(portrait.value).toBe('')
    await nextTick()
    expect(summary.textContent?.trim()).toContain('More fields')
  })

  it('checks the trimmed value of each draft against the server limits', async () => {
    install()
    new Function(localStoreSource)()
    const w = stubs()
    const input = (id: string, value: string) => {
      const field = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    // JavaScript trims U+FEFF and the server does not, so only the trimmed value is at the limit.
    const atLimit = (bytes: number) => '﻿' + 'a'.repeat(bytes) + '﻿'

    w.fetchFolders = async () => []
    const folderArgs: Array<[string, string]> = []
    w.createFolder = async (title, description) => {
      folderArgs.push([title, description])
      return 'F-1'
    }
    w.prksGetFocusedTabContext = () => ({ tabId: 'main', route: { name: 'home' } })
    w.prksNavigate = () => {}
    w.closeModals = () => {
      hideDialogs()
    }
    open(document.getElementById('folder-modal'))
    await flush()
    input('folder-title', atLimit(200))
    input('folder-description', atLimit(4000))
    await nextTick()
    expect(document.getElementById('folder-title-error')).toBeNull()
    expect(document.getElementById('folder-description-error')).toBeNull()
    document.getElementById('save-folder-btn')?.click()
    await flush()
    // The durable store trims what the form passes on.
    expect(folderArgs).toEqual([[atLimit(200), atLimit(4000)]])

    w.prksEnsureAllGroupsCache = async () => []
    const groupBodies: Array<Record<string, unknown>> = []
    w.prksCreatePersonGroupDurably = async (body) => {
      groupBodies.push(body)
      return { entity_id: 'G-1' }
    }
    w.prksResolvePersonGroupParent = async () => ''
    w.prksTakePersonGroupCreateNavigation = () => ({ mode: 'owner', tabId: 'g-tab' })
    open(document.getElementById('group-modal'))
    input('group-name', atLimit(200))
    input('group-description', atLimit(2000))
    document.getElementById('save-group-btn')?.click()
    await flush()
    await flush()
    expect(document.getElementById('group-name-error')).toBeNull()
    expect(groupBodies.map((body) => [body.name, body.description])).toEqual([['a'.repeat(200), 'a'.repeat(2000)]])

    const playlistArgs: Array<[string, string]> = []
    w.createPlaylist = async (title, description) => {
      playlistArgs.push([title, description])
      return 'PL-1'
    }
    w.prksTakePlaylistIndexCreateTabId = () => ''
    open(document.getElementById('playlist-modal'))
    input('playlist-title', atLimit(300))
    input('playlist-description', atLimit(4000))
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(document.getElementById('playlist-description-error')).toBeNull()
    expect(playlistArgs).toEqual([['a'.repeat(300), 'a'.repeat(4000)]])
  })

  it('keeps a refusal at its field until the value changes', async () => {
    install()
    new Function(localStoreSource)()
    const w = stubs()
    const input = (id: string, value: string) => {
      const field = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }

    w.fetchFolders = async () => []
    let folders = 0
    w.createFolder = async () => {
      folders += 1
      return 'F-1'
    }
    open(document.getElementById('folder-modal'))
    await flush()
    input('folder-title', 'Lectures')
    input('folder-description', 'x'.repeat(4001))
    document.getElementById('folder-title')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(document.activeElement?.id).toBe('folder-description')
    expect(folders).toBe(0)

    w.createPlaylist = async () => 'PL-1'
    open(document.getElementById('playlist-modal'))
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    input('playlist-title', ' ')
    await nextTick()
    expect(document.getElementById('playlist-title-error')?.textContent).toContain('Playlist title is required.')
    input('playlist-title', 'x'.repeat(301))
    await nextTick()
    expect(document.getElementById('playlist-title-error')?.textContent).toContain('This name is too long.')

    w.prksEnsureAllGroupsCache = async () => []
    let groups = 0
    w.prksCreatePersonGroupDurably = async () => {
      groups += 1
      return { entity_id: 'G-1' }
    }
    open(document.getElementById('group-modal'))
    await flush()
    input('group-name', 'Analysts')
    input('group-parent-search', '\u65e5'.repeat(67))
    await nextTick()
    const create = document.querySelector('#group-parent-results .result-item--create')
    create?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(document.getElementById('group-parent-search-error')?.textContent).toContain('This name is too long.')
    document.getElementById('group-parent-search')?.dispatchEvent(new FocusEvent('blur'))
    await nextTick()
    expect(document.getElementById('group-parent-search-error')?.textContent).toContain('This name is too long.')
    expect(groups).toBe(0)
  })

  it('offers no unrelated parent when the chosen folder or group left the catalogue', async () => {
    install()
    const input = (id: string, value: string) => {
      const field = document.getElementById(id) as HTMLInputElement
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const w = stubs()
    w.fetchFolders = async () => [{ id: 'F1', title: 'Alpha', parent_id: null }]
    w.prksEnsureAllGroupsCache = async () => [{ id: 'G1', name: 'Alpha' }]
    for (const kind of ['folder', 'group']) {
      open(document.getElementById(`${kind}-modal`))
      await flush()
      input(`${kind}-parent-search`, 'Gone')
      ;(document.getElementById(`${kind}-parent-id`) as HTMLInputElement).value = 'gone'
      document.getElementById(`${kind}-parent-search`)?.dispatchEvent(new FocusEvent('focus'))
      await flush()
      const results = document.getElementById(`${kind}-parent-results`)
      expect(results?.textContent, kind).not.toContain('Alpha')
      input(`${kind}-parent-search`, 'Alp')
      await flush()
      expect(results?.textContent, kind).toContain('Alpha')
      hideDialogs()
    }
  })

  it('reads a programmatic folder title and creates once for a double click', async () => {
    install()
    const w = stubs()
    w.fetchFolders = async () => []
    let calls = 0
    let resolveCreate: (id: string) => void = () => {}
    w.createFolder = (title) => {
      calls += 1
      expect(title).toBe('Opening B')
      return new Promise((resolve) => {
        resolveCreate = resolve
      })
    }
    w.prksGetFocusedTabContext = () => ({ tabId: 'main', route: { name: 'home' } })
    let navigated = ''
    w.prksNavigate = (hash) => {
      navigated = hash
    }
    w.closeModals = () => {
      hideDialogs()
    }
    const modal = document.getElementById('folder-modal')
    open(modal)
    const title = document.getElementById('folder-title') as HTMLInputElement
    title.value = 'Opening B'
    const button = document.getElementById('save-folder-btn') as HTMLButtonElement
    button.click()
    button.click()
    expect(calls).toBe(1)
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(button.textContent?.trim()).toBe('Creating…')
    resolveCreate('F-NEW')
    await flush()
    expect([navigated, message.text]).toEqual(['', 'Folder Opening B created'])
    hideMessage()
  })

  it('refuses a person without a last name and creates one with the durable writer', async () => {
    install()
    const w = stubs()
    const alerts: string[] = []
    w.prksAlertMessage = async (message) => {
      alerts.push(String(message))
    }
    w.parsePersonBirthDeathField = (text) => {
      const value = text.trim()
      if (value === 'bad') return null
      return value
    }
    let created = 0
    w.prksCreatePersonDurably = async (payload) => {
      created += 1
      expect(payload.last_name).toBe('Ada')
      expect(payload.first_name).toBe('Augusta')
      return { entity_id: 'P-1' }
    }
    w.prksTakePersonIndexCreateTabId = () => 'tab-9'
    let hash = ''
    let tabId = ''
    w.prksNavigate = (next, options) => {
      hash = next
      tabId = options?.tabId || ''
    }
    w.closeModals = () => {}
    const askedNames: string[] = []
    w.prksConfirmCreateAnotherPerson = async (name) => {
      askedNames.push(name)
      return true
    }
    const personModal = document.getElementById('person-modal')
    open(personModal)
    await flush()
    document.getElementById('save-person-btn')?.click()
    await flush()
    expect(alerts).toEqual([])
    expect(document.getElementById('person-name-error')?.textContent).toContain('Last name is required.')
    expect(document.activeElement?.id).toBe('person-name')
    expect(created).toBe(0)

    const birth = document.getElementById('person-birth-date') as HTMLInputElement
    birth.value = 'bad'
    document.getElementById('save-person-btn')?.click()
    await flush()
    expect(alerts).toEqual([])
    expect(document.activeElement?.id).toBe('person-name')
    expect(birth.getAttribute('aria-describedby')).toBe('person-date-help person-birth-date-error')
    expect(birth.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById('person-birth-date-error')?.textContent).toContain('valid birth date')
    birth.value = ''
    birth.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(birth.hasAttribute('aria-invalid')).toBe(false)
    expect(birth.getAttribute('aria-describedby')).toBe('person-date-help')

    w.syncPersonAliasesFromNames = () => {
      const aliases = document.getElementById('person-aliases') as HTMLInputElement
      aliases.value = 'Ada'
    }
    const name = document.getElementById('person-name') as HTMLInputElement
    name.value = 'Ada, Augusta'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    document.getElementById('save-person-btn')?.click()
    await flush()
    await flush()
    expect(askedNames).toEqual(['Augusta Ada'])
    expect(created).toBe(1)
    expect((document.getElementById('person-aliases') as HTMLInputElement).value).toBe('Ada')
    expect(hash).toBe('#/people/P-1')
    expect(tabId).toBe('tab-9')
  })

  it('suggests aliases from the name until the user writes their own, and again for the next person', async () => {
    install()
    const from = uiSource.indexOf('function isNameInitialToken')
    const to = uiSource.indexOf('\n}\n', uiSource.indexOf('function syncPersonAliasesFromNames')) + 3
    stubs().syncPersonAliasesFromNames = new Function(
      `${uiSource.slice(from, to)} return syncPersonAliasesFromNames`,
    )() as () => void
    const modal = document.getElementById('person-modal')
    const type = (id: string, value: string) => {
      const field = document.getElementById(id) as HTMLInputElement
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const aliases = () => (document.getElementById('person-aliases') as HTMLInputElement).value

    open(modal)
    await flush()
    type('person-name', 'Lovelace')
    await nextTick()
    expect(aliases()).toContain('Lovelace')
    type('person-aliases', 'Countess')
    type('person-name', 'Byron')
    await nextTick()
    expect(aliases()).toBe('Countess')

    hideDialogs()
    open(modal)
    await flush()
    type('person-name', 'Somerville')
    await nextTick()
    expect(aliases()).toContain('Somerville')
  })

  it('requires a group name and a playlist title before the durable create', async () => {
    install()
    const w = stubs()
    const alerts: string[] = []
    w.prksAlertMessage = async (message) => {
      alerts.push(String(message))
    }
    w.prksEnsureAllGroupsCache = async () => []
    let groups = 0
    w.prksCreatePersonGroupDurably = async (body) => {
      groups += 1
      expect(body.name).toBe('Frankfurt')
      return { entity_id: 'G-1' }
    }
    w.prksResolvePersonGroupParent = async () => ''
    w.prksTakePersonGroupCreateNavigation = () => ({ mode: 'owner', tabId: 'g-tab' })
    let hash = ''
    w.prksNavigate = (next) => {
      hash = next
    }
    w.closeModals = () => {}
    const groupModal = document.getElementById('group-modal')
    open(groupModal)
    document.getElementById('save-group-btn')?.click()
    await flush()
    expect(alerts).toEqual([])
    expect(document.getElementById('group-name-error')?.textContent).toContain('Group name is required.')
    expect(document.activeElement?.id).toBe('group-name')
    const name = document.getElementById('group-name') as HTMLInputElement
    name.value = 'Frankfurt'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(name.hasAttribute('aria-invalid')).toBe(false)
    document.getElementById('save-group-btn')?.click()
    await flush()
    await flush()
    expect(groups).toBe(1)
    expect(hash).toBe('#/people/groups/G-1')

    let playlists = 0
    let playlistArgs: [string, string] | null = null
    w.createPlaylist = async (title, description) => {
      playlists += 1
      // Asserted after the save: an expect in here would be swallowed by its catch.
      playlistArgs = [title, description]
      return 'PL-1'
    }
    w.prksTakePlaylistIndexCreateTabId = () => ''
    const playlistModal = document.getElementById('playlist-modal')
    open(playlistModal)
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(document.getElementById('playlist-title-error')?.textContent).toContain('Playlist title is required.')
    expect(document.getElementById('playlist-title')?.getAttribute('aria-describedby')).toContain('playlist-title-error')
    expect(playlists).toBe(0)
    const title = document.getElementById('playlist-title') as HTMLInputElement
    const description = document.getElementById('playlist-description') as HTMLTextAreaElement
    title.value = '  Lectures  '
    description.value = ' Week one '
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(playlists).toBe(1)
    expect(playlistArgs).toEqual(['Lectures', 'Week one'])

    // A failed create is shown for the form, not as a Title error.
    w.createPlaylist = async () => {
      throw new Error('Server unavailable')
    }
    open(playlistModal)
    title.value = 'Seminars'
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    await flush()
    expect(document.getElementById('playlist-error')?.textContent).toContain('Server unavailable')
    expect(document.getElementById('playlist-error')?.getAttribute('role')).toBe('alert')
    expect(document.getElementById('playlist-title-error')).toBeNull()
    expect(title.getAttribute('aria-invalid')).toBeNull()

    // Retrying with an empty title replaces the stale failure.
    title.value = ''
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(document.getElementById('playlist-error')?.textContent).toBe('')
    expect(document.getElementById('playlist-title-error')?.textContent).toContain('Playlist title is required.')
  })

  it('keeps a reopened Person draft when an older create is still pending', async () => {
    install()
    const w = stubs()
    w.parsePersonBirthDeathField = (text) => text.trim()
    let resolveCreate: (value: { entity_id: string }) => void = () => {}
    let creates = 0
    w.prksCreatePersonDurably = () => {
      creates += 1
      return new Promise((resolve) => {
        resolveCreate = resolve
      })
    }
    let closed = 0
    let navigated = ''
    w.closeModals = () => {
      closed += 1
      hideDialogs()
    }
    w.prksNavigate = (hash) => {
      navigated = hash
    }
    w.prksTakePersonIndexCreateTabId = () => ''
    const modal = document.getElementById('person-modal')
    const name = document.getElementById('person-name') as HTMLInputElement
    const type = (value: string) => {
      name.value = value
      name.dispatchEvent(new Event('input', { bubbles: true }))
    }
    open(modal)
    await flush()
    type('Old')
    document.getElementById('save-person-btn')?.click()
    await flush()
    expect(creates).toBe(1)
    expect(document.getElementById('save-person-btn')?.getAttribute('aria-busy')).toBe('true')

    // Dismiss → reopen clears fields and busy for the new opening.
    hideDialogs()
    await flush()
    // The new opening resets the fields and frees Save.
    open(modal)
    await flush()
    type('New')
    expect(document.getElementById('save-person-btn')?.getAttribute('aria-busy')).not.toBe('true')

    let resolveSecond: (value: { entity_id: string }) => void = () => {}
    w.prksCreatePersonDurably = () => {
      creates += 1
      return new Promise((resolve) => {
        resolveSecond = resolve
      })
    }
    document.getElementById('save-person-btn')?.click()
    await flush()
    expect(creates).toBe(2)

    resolveCreate({ entity_id: 'P-OLD' })
    await flush()
    expect(closed).toBe(0)
    expect(navigated).toBe('')
    expect(name.value).toBe('New')
    expect(document.getElementById('save-person-btn')?.getAttribute('aria-busy')).toBe('true')

    resolveSecond({ entity_id: 'P-NEW' })
    await flush()
    expect(closed).toBe(1)
    expect(navigated).toBe('#/people/P-NEW')
  })

  it('attaches a playlist to the Work captured for that Save opening', async () => {
    install()
    const w = stubs()
    const firstAttach = { workId: 'W-1', tabId: 't1', generation: 1 }
    const secondAttach = { workId: 'W-2', tabId: 't2', generation: 2 }
    w.__prksPendingPlaylistAttach = firstAttach
    w.prksCapturedWorkPanelStill = (pending) => pending === w.__prksPendingPlaylistAttach
    const attached: Array<{ playlistId: string; workId: string }> = []
    const owned: boolean[] = []
    w.addWorkToPlaylist = async (playlistId, workId, still) => {
      attached.push({ playlistId, workId })
      const pending = w.__prksPendingPlaylistAttach
      owned.push(still())
      w.__prksPendingPlaylistAttach = null
      owned.push(still())
      w.__prksPendingPlaylistAttach = pending
    }
    let resolveFirst: (id: string) => void = () => {}
    let resolveSecond: (id: string) => void = () => {}
    let creates = 0
    w.createPlaylist = () => {
      creates += 1
      return new Promise((resolve) => {
        if (creates === 1) resolveFirst = resolve
        else resolveSecond = resolve
      })
    }
    let closed = 0
    w.closeModals = () => {
      closed += 1
      hideDialogs()
    }
    w.prksTakePlaylistIndexCreateTabId = () => ''
    const modal = document.getElementById('playlist-modal')
    open(modal)
    ;(document.getElementById('playlist-title') as HTMLInputElement).value = 'First'
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(creates).toBe(1)

    hideDialogs()
    await flush()
    w.__prksPendingPlaylistAttach = secondAttach
    // The new opening resets the fields and frees Create.
    open(modal)
    await flush()
    ;(document.getElementById('playlist-title') as HTMLInputElement).value = 'Second'
    document.getElementById('save-playlist-btn')?.click()
    await flush()
    expect(creates).toBe(2)

    resolveFirst('PL-OLD')
    await flush()
    expect(attached).toEqual([])
    expect(closed).toBe(0)
    expect(w.__prksPendingPlaylistAttach).toBe(secondAttach)

    resolveSecond('PL-NEW')
    await flush()
    expect(attached).toEqual([{ playlistId: 'PL-NEW', workId: 'W-2' }])
    expect(owned).toEqual([true, false])
    expect(w.__prksPendingPlaylistAttach).toBeNull()
    expect(closed).toBe(1)
  })
})
