import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import HeldChangesDialog from './HeldChangesDialog.vue'
import LibraryRoleStatus from './LibraryRoleStatus.vue'
import { applyNotesRole, lockNotes } from './notes-reading'

const NOTE = { op_id: 'op-1', held_for: 'role', operation: 'SET_WORK_PRIVATE_NOTE', payload: { text: 'Mine' } }
const RESTORED = { op_id: 'op-2', operation: 'SET_WORK_PRIVATE_NOTE' }

type Listener = (event: Record<string, unknown>) => void

function page(initial: 'editor' | 'reader', kept: unknown[] = []) {
  const state = { role: initial, kept, scope: null as Listener | null, sync: null as Listener | null }
  const render = vi.fn(async () => undefined)
  const pane = { tabId: 'T-1', endEdits: vi.fn(), lastResolvedRoute: { canonicalHash: '#/works/W-1' }, getResource: () => null }
  const openModal = vi.fn()
  const store = {
    listRestored: vi.fn(async () => state.kept),
    resumeHeld: vi.fn(async () => { state.kept = []; return 1 }),
    discardRestored: vi.fn(async (id: string) => {
      state.kept = state.kept.filter((row) => (row as typeof NOTE).op_id !== id)
    }),
  }
  const wake = vi.fn(async () => undefined)
  const changed = vi.fn()
  Object.assign(window, {
    prksBrowserScope: { resolve: async () => null, subscribe: (fn: Listener) => { state.scope = fn } },
    prksSync: { store, wake, changed, subscribe: (fn: Listener) => { state.sync = fn } },
    prksLibraryReadOnly: () => state.role === 'reader',
    prksForEachLiveTabContext: (fn: (ctx: unknown) => void) => fn(pane),
    prksRenderTabRoute: render,
    prksAnyModalOpen: () => false,
    prksRefusedChange: () => ({ what: 'Reminders', why: '' }),
    prksChangeText: () => 'Mine',
    prksConfirmDestructive: vi.fn(async () => true),
    prksWorkPrivateNoteConflictDiscarded: vi.fn(),
    prksAlertMessage: vi.fn(),
    openModal,
    closeModals: vi.fn(),
  })
  const become = async (role: 'editor' | 'reader') => {
    const previous = state.role
    state.role = role
    state.scope?.({ type: 'role', role, previous })
    await flushPromises()
  }
  return { state, store, wake, changed, render, openModal, pane, become }
}

describe('the role of the account', () => {
  let role: typeof import('./role')
  let mounted: VueWrapper[] = []

  beforeEach(async () => {
    vi.resetModules()
    role = await import('./role')
  })

  afterEach(() => {
    mounted.forEach((wrapper) => wrapper.unmount())
    mounted = []
    document.body.replaceChildren()
  })

  it('asks once, with an editing role, about the changes that were held', async () => {
    const at = page('reader', [NOTE, RESTORED])
    role.registerLibraryRole(window)
    await flushPromises()
    expect(role.heldChanges.value).toEqual([NOTE])
    expect(at.openModal).not.toHaveBeenCalled()
    await at.become('editor')
    expect(at.openModal).toHaveBeenCalledExactlyOnceWith(role.HELD_CHANGES_DIALOG_ID)
    await at.become('reader')
    await at.become('editor')
    expect(at.openModal).toHaveBeenCalledOnce()
  })

  it('renders open pages again after a role change, once the queue let the changes go', async () => {
    const at = page('editor')
    role.registerLibraryRole(window)
    await flushPromises()
    expect(at.render).not.toHaveBeenCalled()
    const order: string[] = []
    at.wake.mockImplementation(async () => {
      at.state.kept = [NOTE]
      order.push('wake')
      at.state.sync?.({ heldChanged: true })
      await vi.waitFor(() => { expect(role.heldChanges.value).toEqual([NOTE]) })
    })
    vi.mocked(window.prksWorkPrivateNoteConflictDiscarded!).mockImplementation(() => { order.push('note') })
    at.render.mockImplementation(async () => { order.push('render') })
    await at.become('reader')
    await vi.waitFor(() => { expect(order).toEqual(['wake', 'note', 'render']) })
    expect(role.readOnly.value).toBe(true)
  })

  it('closes an open command palette, which offers what the last role could do', async () => {
    const at = page('editor')
    window.prksCloseCommandPalette = vi.fn()
    role.registerLibraryRole(window)
    await flushPromises()
    expect(window.prksCloseCommandPalette).not.toHaveBeenCalled()
    at.wake.mockImplementation(() => new Promise(() => undefined))
    await at.become('reader')
    expect(window.prksCloseCommandPalette).toHaveBeenCalledOnce()
  })

  it('closes the open forms of a pane without typed text', async () => {
    const at = page('editor')
    role.registerLibraryRole(window)
    await flushPromises()
    await at.become('reader')
    expect(at.pane.endEdits).toHaveBeenCalledOnce()
    expect(at.pane.endEdits.mock.invocationCallOrder[0]!).toBeLessThan(at.render.mock.invocationCallOrder[0]!)
    expect(window.prksAlertMessage).not.toHaveBeenCalled()
    await at.become('editor')
    expect(at.pane.endEdits).toHaveBeenCalledOnce()
  })

  it('leaves a pane with typed text as it is and says that the text cannot be saved', async () => {
    const at = page('editor')
    const { pageLeaveGuard } = await import('../../lifecycle/page-leave-guard')
    let typed = true
    pageLeaveGuard().hold('work-metadata:T-1', () => typed)
    pageLeaveGuard().hold('work-metadata:T-11', () => true)
    role.registerLibraryRole(window)
    await flushPromises()
    await at.become('reader')
    expect(at.pane.endEdits).not.toHaveBeenCalled()
    expect(at.render).not.toHaveBeenCalled()
    expect(window.prksAlertMessage).toHaveBeenCalledOnce()
    await at.become('editor')
    expect(at.render).not.toHaveBeenCalled()
    typed = false
    await at.become('reader')
    expect(at.pane.endEdits).toHaveBeenCalledOnce()
    expect(window.prksAlertMessage).toHaveBeenCalledOnce()
  })

  it('closes an untouched form in a dialog, and keeps one with typed text but not its save', async () => {
    const at = page('editor')
    const dialogs = await import('../../modal/dialogs')
    const { default: ModalDialog } = await import('../../modal/ModalDialog.vue')
    vi.mocked(window.closeModals!).mockImplementation(() => { dialogs.hideDialogs() })
    const save = vi.fn()
    const wrapper = mount(ModalDialog, {
      props: { id: 'folder-modal', title: 'New Folder', edits: true },
      slots: { default: () => h('input', { onKeydown: save }) },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    role.registerLibraryRole(window)
    await flushPromises()
    const open = async () => {
      dialogs.showDialog('folder-modal')
      await flushPromises()
      dialogs.captureDialogBaseline('folder-modal')
    }
    await open()
    await at.become('reader')
    expect(dialogs.dialogState.active).toBeNull()
    expect(window.prksAlertMessage).not.toHaveBeenCalled()

    await at.become('editor')
    await open()
    const field = wrapper.get('input')
    await field.setValue('Typed')
    await field.trigger('keydown', { key: 'Enter' })
    expect(save).toHaveBeenCalledOnce()
    await at.become('reader')
    expect(dialogs.dialogState.active).toBe('folder-modal')
    expect(window.prksAlertMessage).toHaveBeenCalledOnce()
    await field.trigger('keydown', { key: 'Enter' })
    expect(save).toHaveBeenCalledOnce()
    expect(field.element.value).toBe('Typed')
  })

  it('sends no form by Enter when its save is hidden', async () => {
    const at = page('editor')
    role.registerLibraryRole(window)
    await flushPromises()
    const sent = vi.fn((event: Event) => { event.preventDefault() })
    const form = document.createElement('form')
    form.innerHTML = '<input><button type="submit">Save</button>'
    form.addEventListener('submit', sent)
    document.body.append(form)
    const save = form.querySelector('button')!
    save.checkVisibility = () => window.prksLibraryReadOnly?.() !== true
    form.requestSubmit()
    expect(sent).toHaveBeenCalledOnce()
    await at.become('reader')
    form.requestSubmit()
    expect(sent).toHaveBeenCalledOnce()
    save.remove()
    form.requestSubmit()
    expect(sent).toHaveBeenCalledTimes(2)
  })

  it('loads the page of a hidden tab again when it is chosen, unless its note is not saved', async () => {
    const at = page('editor')
    const editor = { codemirror: { setOption: vi.fn() }, value: () => 'Mine', isPreviewActive: () => false, togglePreview: vi.fn() }
    const hidden = { tabId: 'T-2', suspended: true, unmount: vi.fn(), getResource: () => null }
    const drafting = { tabId: 'T-3', suspended: true, unmount: vi.fn(), lastResolvedRoute: at.pane.lastResolvedRoute,
      getResource: (kind: string) => (kind === 'workNotes' ? { editor, drafting: true } : null) }
    window.prksForEachLiveTabContext = (fn) => { fn(hidden); fn(drafting) }
    role.registerLibraryRole(window)
    await flushPromises()
    await at.become('reader')
    expect(hidden.unmount).toHaveBeenCalledOnce()
    expect(drafting.unmount).not.toHaveBeenCalled()
    expect(editor.codemirror.setOption).toHaveBeenCalledWith('readOnly', true)
    expect(at.render).not.toHaveBeenCalled()
  })

  it('reads the held changes again when another page or Diagnostics changed them', async () => {
    const at = page('reader', [NOTE])
    role.registerLibraryRole(window)
    await flushPromises()
    at.state.kept = []
    at.state.sync?.({ heldChanged: true })
    await flushPromises()
    expect(role.heldChanges.value).toEqual([])
  })

  it('follows a store it cannot read without a held change', async () => {
    const at = page('reader', [NOTE])
    at.store.listRestored.mockRejectedValue(new Error('closed'))
    role.registerLibraryRole(window)
    await flushPromises()
    expect(role.readOnly.value).toBe(true)
    expect(role.heldChanges.value).toEqual([])
  })

  it('shows the role and the number of held changes in the top bar', async () => {
    const at = page('reader', [NOTE])
    const status = (await import('./LibraryRoleStatus.vue')).default as typeof LibraryRoleStatus
    role.registerLibraryRole(window)
    await flushPromises()
    const wrapper = mount(status, { attachTo: document.body })
    mounted.push(wrapper)
    expect(wrapper.text()).toContain('Reader')
    const open = wrapper.get('[data-prks-role="held-changes-open"]')
    expect(open.text()).toBe('1 change on hold')
    await open.trigger('click')
    expect(at.openModal).toHaveBeenCalledWith(role.HELD_CHANGES_DIALOG_ID, { returnFocus: open.element })
  })

  async function dialog() {
    const component = (await import('./HeldChangesDialog.vue')).default as typeof HeldChangesDialog
    role.registerLibraryRole(window)
    await flushPromises()
    const wrapper = mount(component, { attachTo: document.body })
    mounted.push(wrapper)
    await flushPromises()
    return wrapper
  }
  const button = (name: string) =>
    [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === name)

  it('offers a Reader the text, and no send', async () => {
    page('reader', [NOTE])
    await dialog()
    expect(document.querySelectorAll('[data-prks-role="held-change"]')).toHaveLength(1)
    expect(button('Copy text')).toBeDefined()
    expect(document.querySelector('[data-prks-role="held-changes-send"]')).toBeNull()
  })

  it('sends only after the answer, and closes', async () => {
    const at = page('editor', [NOTE])
    await dialog()
    expect(at.store.resumeHeld).not.toHaveBeenCalled()
    button('Send 1 change')!.click()
    await flushPromises()
    expect(at.store.resumeHeld).toHaveBeenCalledOnce()
    expect(at.changed).toHaveBeenCalledOnce()
    expect(window.closeModals).toHaveBeenCalled()
    expect(role.heldChanges.value).toEqual([])
  })

  it('keeps the changes when they cannot return to the queue', async () => {
    const at = page('editor', [NOTE])
    at.store.resumeHeld.mockRejectedValue(new Error('full'))
    await dialog()
    button('Send 1 change')!.click()
    await flushPromises()
    expect(document.body.textContent).toContain('could not be prepared for sending')
    expect(role.heldChanges.value).toEqual([NOTE])
    expect(at.changed).not.toHaveBeenCalled()
  })

  it('discards one change after a confirmation', async () => {
    const at = page('reader', [NOTE])
    await dialog()
    vi.mocked(window.prksConfirmDestructive!).mockResolvedValueOnce(false)
    button('Discard')!.click()
    await flushPromises()
    expect(at.store.discardRestored).not.toHaveBeenCalled()
    button('Discard')!.click()
    await flushPromises()
    expect(at.store.discardRestored).toHaveBeenCalledExactlyOnceWith('op-1')
    expect(window.closeModals).toHaveBeenCalled()
  })
})

describe('Research Notes of a Reader', () => {
  function notes(session: { drafting?: boolean; saveError?: boolean } = {}) {
    document.body.innerHTML = '<div><div class="work-notes-editor-wrap"></div></div>'
    let preview = false
    const setOption = vi.fn()
    const editor = {
      codemirror: { setOption },
      value: () => 'Not saved yet',
      isPreviewActive: () => preview,
      togglePreview: () => { preview = !preview },
    }
    const resource = { editor, ...session }
    const pane = {
      getResource: () => resource,
      query: (selector: string) => document.querySelector(selector),
    }
    return { pane, setOption, preview: () => preview }
  }
  const notice = () => document.querySelector('[data-prks-role="notes-read-only"]')

  it('opens the preview without typing, and gives both back with an editing role', () => {
    const at = notes()
    window.prksLibraryReadOnly = () => true
    applyNotesRole(at.pane)
    expect(at.preview()).toBe(true)
    expect(at.setOption).toHaveBeenLastCalledWith('readOnly', true)
    expect(notice()).toBeNull()
    window.prksLibraryReadOnly = () => false
    applyNotesRole(at.pane)
    expect(at.preview()).toBe(false)
    expect(at.setOption).toHaveBeenLastCalledWith('readOnly', false)
  })

  it('stays closed for the text of a deleted record, whatever the role', () => {
    const at = notes({ drafting: true })
    window.prksLibraryReadOnly = () => false
    lockNotes(at.pane, true)
    expect(at.preview()).toBe(true)
    applyNotesRole(at.pane)
    expect(at.setOption).toHaveBeenLastCalledWith('readOnly', true)
    expect(notice()).toBeNull()
    lockNotes(at.pane, false)
    expect(at.preview()).toBe(false)
    expect(at.setOption).toHaveBeenLastCalledWith('readOnly', false)
  })

  it('leaves the preview an Editor chose alone', () => {
    const at = notes()
    window.prksLibraryReadOnly = () => false
    at.pane.getResource().editor.togglePreview()
    applyNotesRole(at.pane)
    expect(at.preview()).toBe(true)
    expect(at.setOption).not.toHaveBeenCalled()
  })

  it('says that typed text is not saved, and copies it', async () => {
    const at = notes({ drafting: true })
    const copy = vi.fn(async () => undefined)
    window.prksCopyTextToClipboard = copy
    window.prksLibraryReadOnly = () => true
    applyNotesRole(at.pane)
    applyNotesRole(at.pane)
    expect(document.querySelectorAll('[data-prks-role="notes-read-only"]')).toHaveLength(1)
    notice()!.querySelector('button')!.click()
    await flushPromises()
    expect(copy).toHaveBeenCalledWith('Not saved yet')
    expect(notice()!.querySelector('button')!.textContent).toBe('Copied')
  })
})
