import { defineComponent, h as render, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PrksApiError } from '../../api/http'
import SavedViewForm from './SavedViewForm.vue'
import { savedViewActionMessage, type SavedViewRecords } from './records'
import { beginOpening, dialogsClosed, isDialogDirty, provideDialogId, registerDialog, resetDialogsForTest, showDialog } from '../../modal/dialogs'

interface Harness {
  records: {
    create: ReturnType<typeof vi.fn>
    closeCreate: ReturnType<typeof vi.fn>
    update: ReturnType<typeof vi.fn>
    get: ReturnType<typeof vi.fn>
  }
  opened: string[]
  navigations: Array<{ hash: string; options?: unknown }>
  closes: number
  alerts: Array<{ title: string; message: string }>
  returnFocus?: HTMLElement | null
}

let h: Harness
let wrapper: { unmount: () => void } | null = null
let form: { vm?: { title?: string } } | null = null

function shell(): HTMLElement {
  return document.getElementById('saved-view-modal') as HTMLElement
}

function input(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement
}

function visible(id: string): boolean {
  return (document.getElementById(id) as HTMLElement).style.display !== 'none'
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

async function type(id: string, value: string): Promise<void> {
  const el = input(id)
  el.value = value
  el.dispatchEvent(new Event('input'))
  await nextTick()
}

async function clickSave(): Promise<void> {
  ;(document.getElementById('save-saved-view-btn') as HTMLButtonElement).click()
  await flush()
}

beforeEach(() => {
  document.body.innerHTML =
    '<div id="saved-view-modal" class="modal hidden">' +
    '<div id="saved-view-modal-vue" class="modal-body"></div><div id="saved-view-modal-footer"></div></div><div id="app"></div>'
  h = {
    records: {
      create: vi.fn(async () => ({ id: 'SV-NEW' })),
      closeCreate: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      get: vi.fn(async () => null),
    },
    opened: [],
    navigations: [],
    closes: 0,
    alerts: [],
  }
  window.prksSavedViewRecords = {
    ...h.records,
    actionMessage: savedViewActionMessage,
  } as unknown as SavedViewRecords
  window.openModal = (id: string, options?: { returnFocus?: HTMLElement | null }) => {
    h.opened.push(id)
    h.returnFocus = options?.returnFocus ?? null
    document.getElementById(id)?.classList.remove('hidden')
  }
  window.requestModalClose = () => {
    h.closes += 1
    shell().classList.add('hidden')
    return true
  }
  window.prksNavigate = (hash: string, options?: unknown) => {
    h.navigations.push({ hash, options })
  }
  window.prksAlertDialog = async (opts) => {
    h.alerts.push(opts)
  }
  // Mounted inside a dialog body, as ModalDialog renders it.
  wrapper = mount(defineComponent({
    setup() {
      provideDialogId('saved-view-modal')
      return () => render(SavedViewForm)
    },
  }), { attachTo: '#saved-view-modal-vue' })
  form = (wrapper as unknown as { findComponent: (c: unknown) => { vm?: { title?: string } } }).findComponent(SavedViewForm)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  resetDialogsForTest()
  delete window.prksSavedViewRecords
  delete window.openModal
  delete window.requestModalClose
  delete window.prksNavigate
  delete window.prksAlertDialog
  delete window.prksOfflineGuardMutation
  delete (window as unknown as { prksGetMainTabContext?: unknown }).prksGetMainTabContext
  window.location.hash = ''
})

describe('Saved View form', () => {
  it('installs the openers and removes them on unmount', () => {
    expect(typeof window.prksOpenSavedViewModal).toBe('function')
    expect(typeof window.prksOpenSavedViewModalFromCurrentSearch).toBe('function')
    expect(typeof window.prksOpenSavedViewModalForCurrentView).toBe('function')
    wrapper?.unmount()
    wrapper = null
    expect(window.prksOpenSavedViewModal).toBeUndefined()
    expect(window.prksOpenSavedViewModalFromCurrentSearch).toBeUndefined()
    expect(window.prksOpenSavedViewModalForCurrentView).toBeUndefined()
  })

  it('keeps a format in the words of the search', async () => {
    window.prksOpenSavedViewModalFromCurrentSearch?.('#/search?q=%21format+video')
    await flush()
    const format = document.querySelector<HTMLSelectElement>('[data-prks-role=format-filter]')!
    expect(format.value).toBe('video')
    format.value = 'pictures'
    format.dispatchEvent(new Event('change'))
    await flush()
    expect(input('saved-view-q').value).toBe('!format pictures')
  })

  it('opens from the Search owner hash and creates the view', async () => {
    window.location.hash = '#/folders'
    window.prksOpenSavedViewModalFromCurrentSearch?.('#/search?q=critical%20theory&author=Adorno')
    await flush()
    expect(h.opened).toEqual(['saved-view-modal'])
    expect(form?.vm?.title).toBe('Save View')
    expect(input('saved-view-q').value).toBe('critical theory')
    expect(input('saved-view-author').value).toBe('Adorno')
    expect(document.getElementById('saved-view-q-label')?.textContent?.trim()).toBe('Keywords')
    await type('saved-view-name', 'Adorno — Culture Industry')
    await clickSave()
    expect(h.records.create).toHaveBeenCalledWith({
      name: 'Adorno — Culture Industry',
      search: { mode: 'advanced', q: 'critical theory', tag: '', author: 'Adorno', publisher: '', copy_kind: '', copy_place: '' },
    }, expect.any(String))
    expect(h.records.closeCreate).not.toHaveBeenCalled()
    expect(h.closes).toBe(1)
    expect(h.navigations).toEqual([{ hash: '#/views/SV-NEW', options: undefined }])
  })

  it('alerts instead of opening when the search cannot be saved', async () => {
    window.prksOpenSavedViewModalFromCurrentSearch?.('#/search?q=x&tag=y')
    await flush()
    expect(h.opened).toEqual([])
    expect(h.alerts).toEqual([
      { title: 'Cannot save view', message: 'This search combination cannot be saved as a view.' },
    ])
  })

  it('keeps the dialog closed offline', async () => {
    window.prksOfflineGuardMutation = () => true
    window.prksOpenSavedViewModal?.({ name: 'Offline' })
    await flush()
    expect(h.opened).toEqual([])
  })

  it('requires a name and sends nothing', async () => {
    window.prksOpenSavedViewModal?.()
    await flush()
    await clickSave()
    expect(document.getElementById('saved-view-name-error')?.textContent).toBe('Name is required.')
    expect(input('saved-view-name').getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement?.id).toBe('saved-view-name')
    expect(h.records.create).not.toHaveBeenCalled()
  })

  it('submits on Enter in the name field', async () => {
    window.prksOpenSavedViewModal?.({ definition: { mode: 'all', q: 'x' } })
    await flush()
    await type('saved-view-name', 'Enter view')
    input('saved-view-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(h.records.create).toHaveBeenCalledTimes(1)
  })

  it('accepts Enter from a search field after composition finishes', async () => {
    window.prksOpenSavedViewModal?.({ definition: { mode: 'advanced', q: 'cities' } })
    await flush()
    await type('saved-view-name', 'Reading list')
    await type('saved-view-author', 'Jacobs')
    const author = input('saved-view-author')
    author.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
    await flush()
    expect(h.records.create).not.toHaveBeenCalled()
    author.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(h.records.create).toHaveBeenCalledTimes(1)
  })

  it('ignores a held Enter key: its repeats are not another save', async () => {
    window.prksOpenSavedViewModal?.({ definition: { mode: 'all', q: 'x' } })
    await flush()
    await type('saved-view-name', 'Held view')
    input('saved-view-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, repeat: true }))
    await flush()
    expect(h.records.create).not.toHaveBeenCalled()
  })

  it('shows and hides fields by mode', async () => {
    window.prksOpenSavedViewModal?.({ definition: { mode: 'all', q: 'x' } })
    await flush()
    expect(visible('saved-view-field-q-wrap')).toBe(true)
    expect(visible('saved-view-field-tag-wrap')).toBe(false)
    expect(visible('saved-view-field-author-wrap')).toBe(false)
    expect(document.getElementById('saved-view-q-label')?.textContent?.trim()).toBe('All fields')
    const tag = document.querySelector<HTMLInputElement>('input[name="saved-view-mode"][value="tag"]')!
    tag.checked = true
    tag.dispatchEvent(new Event('change'))
    await nextTick()
    expect(visible('saved-view-field-q-wrap')).toBe(false)
    expect(visible('saved-view-field-tag-wrap')).toBe(true)
    expect(visible('saved-view-field-author-wrap')).toBe(true)
    expect(visible('saved-view-field-publisher-wrap')).toBe(true)
  })

  it('keeps a stale edit open as a decision and saves it knowingly against the current view (#873)', async () => {
    ;(window as unknown as { prksGetMainTabContext: () => unknown }).prksGetMainTabContext = () => ({
      getEntity: (type: string) =>
        type === 'savedView'
          ? { id: 'SV-MAIN', name: 'Reading', search: { mode: 'all', q: 'history', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' }, revision: 1 }
          : null,
    })
    h.records.update.mockImplementationOnce(async () => {
      throw new PrksApiError('This Saved View changed in another tab.', 409, 'revision_conflict')
    })
    h.records.get.mockImplementationOnce(async () => ({ id: 'SV-MAIN', revision: 2 }))
    window.prksOpenSavedViewModalForCurrentView?.()
    await flush()
    await type('saved-view-name', 'Reading list')
    await clickSave()
    expect(h.records.update).toHaveBeenLastCalledWith('SV-MAIN', expect.objectContaining({ name: 'Reading list' }), 1)
    expect(h.closes).toBe(0)
    expect(document.getElementById('saved-view-modal-error')?.textContent).toContain('changed in another tab')
    expect(input('saved-view-name').value).toBe('Reading list')
    await clickSave()
    expect(h.records.update).toHaveBeenLastCalledWith('SV-MAIN', expect.objectContaining({ name: 'Reading list' }), 2)
    expect(h.closes).toBe(1)
  })

  it('edits the current Main view and refreshes in place', async () => {
    ;(window as unknown as { prksGetMainTabContext: () => unknown }).prksGetMainTabContext = () => ({
      getEntity: (type: string) =>
        type === 'savedView'
          ? { id: 'SV-MAIN', name: 'Main View', search: { mode: 'tag', q: '', tag: 'T', author: '', publisher: '', copy_kind: '', copy_place: '' }, revision: 4 }
          : null,
    })
    window.location.hash = '#/views/SV-MAIN'
    window.prksOpenSavedViewModalForCurrentView?.()
    await flush()
    expect(form?.vm?.title).toBe('Edit Saved View')
    expect(document.getElementById('save-saved-view-btn')?.textContent?.trim()).toBe('Save changes')
    expect(input('saved-view-name').value).toBe('Main View')
    expect(input('saved-view-tag').value).toBe('T')
    await clickSave()
    expect(h.records.update).toHaveBeenCalledWith('SV-MAIN', {
      name: 'Main View',
      search: { mode: 'tag', q: '', tag: 'T', author: '', publisher: '', copy_kind: '', copy_place: '' },
    }, 4)
    expect(h.closes).toBe(1)
    expect(h.navigations).toEqual([{ hash: '#/views/SV-MAIN', options: { replace: true } }])
  })

  it('hands the shell the opener that lost focus while it loaded', async () => {
    const opener = document.createElement('button')
    window.prksOpenSavedViewModal?.({ viewId: 'SV-1', name: 'X', returnFocus: opener })
    await flush()
    expect(h.returnFocus).toBe(opener)
    window.prksOpenSavedViewModal?.({ name: 'Y' })
    await flush()
    expect(h.returnFocus).toBeNull()
  })

  it('ignores Edit this Saved View with no record', async () => {
    ;(window as unknown as { prksGetMainTabContext: () => unknown }).prksGetMainTabContext = () => ({
      getEntity: () => null,
    })
    window.prksOpenSavedViewModalForCurrentView?.()
    await flush()
    expect(h.opened).toEqual([])
  })

  it('keeps the dialog open with the server refusal', async () => {
    h.records.create.mockRejectedValueOnce(
      new PrksApiError('A Saved View with that name already exists.', 409, 'conflict'),
    )
    window.prksOpenSavedViewModal?.({ name: 'Taken', definition: { mode: 'all', q: 'x' } })
    await flush()
    await clickSave()
    expect(h.closes).toBe(0)
    const error = document.getElementById('saved-view-modal-error') as HTMLElement
    expect(error.textContent).toBe('A Saved View with that name already exists.')
    expect(error.classList.contains('hidden')).toBe(false)
    expect((document.getElementById('save-saved-view-btn') as HTMLButtonElement).disabled).toBe(false)
  })

  it('does not close or navigate after the dialog was dismissed', async () => {
    let resolve: (value: { id: string }) => void = () => {}
    h.records.create.mockImplementationOnce(() => new Promise((r) => (resolve = r)))
    window.prksOpenSavedViewModal?.({ name: 'Late', definition: { mode: 'all', q: 'x' } })
    await flush()
    await clickSave()
    expect(input('saved-view-name').readOnly).toBe(true)
    expect((document.querySelector('input[name="saved-view-mode"]') as HTMLInputElement).disabled).toBe(true)
    shell().classList.add('hidden')
    resolve({ id: 'SV-LATE' })
    await flush()
    expect(h.closes).toBe(0)
    expect(h.navigations).toEqual([])
  })

  it('a newer opening starts clean and drops the older save', async () => {
    let resolve: (value: { id: string }) => void = () => {}
    h.records.create.mockImplementationOnce(() => new Promise((r) => (resolve = r)))
    window.prksOpenSavedViewModal?.({ name: 'First', definition: { mode: 'all', q: 'x' } })
    await flush()
    await clickSave()
    window.prksOpenSavedViewModal?.({ viewId: 'SV-2', name: 'Second' })
    await flush()
    expect(input('saved-view-name').value).toBe('Second')
    expect((document.getElementById('save-saved-view-btn') as HTMLButtonElement).disabled).toBe(false)
    resolve({ id: 'SV-FIRST' })
    await flush()
    expect(h.closes).toBe(0)
    expect(h.navigations).toEqual([])
    expect(h.records.closeCreate).toHaveBeenCalledWith(h.records.create.mock.calls[0][1])
  })

  it('holds a create PRKS did not answer and resends it under the same key (#822)', async () => {
    h.records.create.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    window.prksOpenSavedViewModal?.({ name: 'Once', definition: { mode: 'all', q: 'x' } })
    await flush()
    await clickSave()
    expect(h.closes).toBe(0)
    expect(document.getElementById('saved-view-modal-error')?.textContent).toBe(
      'PRKS did not confirm the save. Save again: PRKS creates this view only once.',
    )
    expect(input('saved-view-name').readOnly).toBe(true)
    expect(input('saved-view-q').readOnly).toBe(true)
    expect((document.querySelector('input[name="saved-view-mode"]') as HTMLInputElement).disabled).toBe(true)
    await clickSave()
    const [first, again] = h.records.create.mock.calls
    expect(again).toEqual(first)
    expect(h.records.closeCreate).not.toHaveBeenCalled()
    expect(h.navigations).toEqual([{ hash: '#/views/SV-NEW', options: undefined }])
  })

  it('closes the key of an unanswered create when the dialog opens again', async () => {
    h.records.create.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    window.prksOpenSavedViewModal?.({ name: 'Left', definition: { mode: 'all', q: 'x' } })
    await flush()
    await clickSave()
    window.prksOpenSavedViewModal?.({ name: 'Next', definition: { mode: 'all', q: 'y' } })
    await flush()
    expect(h.records.closeCreate).toHaveBeenCalledWith(h.records.create.mock.calls[0][1])
    expect(input('saved-view-name').readOnly).toBe(false)
    await clickSave()
    expect(h.records.create.mock.calls[1][1]).not.toBe(h.records.create.mock.calls[0][1])
  })

  describe('a create left unanswered (#822)', () => {
    const offline = () => new TypeError('Failed to fetch')
    const status = () => document.getElementById('saved-view-modal-status')?.textContent
    const error = () => document.getElementById('saved-view-modal-error')?.textContent

    async function leaveUnanswered(name: string): Promise<string> {
      h.records.create.mockRejectedValueOnce(offline())
      window.prksOpenSavedViewModal?.({ name, definition: { mode: 'all', q: 'x' } })
      await flush()
      await clickSave()
      shell().classList.add('hidden')
      dialogsClosed()
      await flush()
      return h.records.create.mock.calls[0][1] as string
    }

    it('keeps a create whose close failed and resends it under its key at the next opening', async () => {
      h.records.closeCreate.mockRejectedValue(offline())
      const key = await leaveUnanswered('Left')
      expect(h.records.closeCreate).toHaveBeenCalledWith(key)
      window.prksOpenSavedViewModal?.({ name: 'Edited', definition: { mode: 'all', q: 'y' } })
      await flush()
      expect(h.records.closeCreate).toHaveBeenCalledTimes(2)
      expect(input('saved-view-name').value).toBe('Left')
      expect(input('saved-view-name').readOnly).toBe(true)
      expect(error()).toBe('PRKS did not confirm an earlier save of this view. Save again: PRKS creates it only once.')
      await clickSave()
      expect(h.records.create).toHaveBeenCalledTimes(2)
      expect(h.records.create.mock.calls[1]).toEqual(h.records.create.mock.calls[0])
      expect(h.navigations).toEqual([{ hash: '#/views/SV-NEW', options: undefined }])
    })

    it('waits for a held close before the next opening may save', async () => {
      let answer: (view: { id: string } | null) => void = () => {}
      h.records.closeCreate.mockImplementationOnce(() => new Promise((r) => (answer = r)))
      const key = await leaveUnanswered('Left')
      window.prksOpenSavedViewModal?.({ name: 'Next', definition: { mode: 'all', q: 'y' } })
      await flush()
      expect(h.records.closeCreate).toHaveBeenCalledTimes(1)
      expect(input('saved-view-name').value).toBe('Left')
      expect(status()).toBe('Checking whether PRKS saved “Left”…')
      await clickSave()
      expect(h.records.create).toHaveBeenCalledTimes(1)
      answer(null)
      await flush()
      expect(input('saved-view-name').value).toBe('Next')
      expect(input('saved-view-name').readOnly).toBe(false)
      expect(status()).toBe('')
      await clickSave()
      expect(h.records.create.mock.calls[1][1]).not.toBe(key)
    })

    it('compares with the fields of this opening, not with the create it waited for', async () => {
      let answer: (view: { id: string } | null) => void = () => {}
      h.records.closeCreate.mockImplementationOnce(() => new Promise((r) => (answer = r)))
      await leaveUnanswered('Left')
      const id = 'saved-view-modal'
      registerDialog(id)
      window.openModal = () => {
        shell().classList.remove('hidden')
        showDialog(id)
        beginOpening(id)
      }
      window.prksOpenSavedViewModal?.({ name: 'Next', definition: { mode: 'all', q: 'y' } })
      await flush()
      expect(isDialogDirty(id)).toBe(false)
      answer(null)
      await flush()
      expect(input('saved-view-name').value).toBe('Next')
      expect(isDialogDirty(id)).toBe(false)
      await type('saved-view-name', 'Next one')
      expect(isDialogDirty(id)).toBe(true)
    })

    it('reports a left create that PRKS committed', async () => {
      h.records.closeCreate.mockResolvedValueOnce({ id: 'SV-LEFT' })
      await leaveUnanswered('Left')
      window.prksOpenSavedViewModal?.({ name: 'Next', definition: { mode: 'all', q: 'y' } })
      await flush()
      expect(status()).toBe('An earlier save created “Left”.')
      expect(input('saved-view-name').value).toBe('Next')
      expect(input('saved-view-name').readOnly).toBe(false)
    })

    it('reports a create left while it was on the wire once its close answers committed', async () => {
      h.records.create.mockImplementationOnce(() => new Promise(() => {}))
      h.records.closeCreate.mockResolvedValueOnce({ id: 'SV-LEFT' })
      window.prksOpenSavedViewModal?.({ name: 'Sent', definition: { mode: 'all', q: 'x' } })
      await flush()
      await clickSave()
      shell().classList.add('hidden')
      dialogsClosed()
      await flush()
      window.prksOpenSavedViewModal?.({ name: 'Next', definition: { mode: 'all', q: 'y' } })
      await flush()
      expect(h.records.closeCreate).toHaveBeenCalledTimes(1)
      expect(status()).toBe('An earlier save created “Sent”.')
      expect(input('saved-view-name').value).toBe('Next')
    })

    it('an edit neither shows nor drops a held create', async () => {
      h.records.closeCreate.mockRejectedValue(offline())
      await leaveUnanswered('Left')
      window.prksOpenSavedViewModal?.({ viewId: 'SV-2', baseRevision: 0, name: 'Second' })
      await flush()
      expect(input('saved-view-name').value).toBe('Second')
      await clickSave()
      expect(h.records.update).toHaveBeenCalled()
      window.prksOpenSavedViewModal?.({ name: 'Next' })
      await flush()
      expect(input('saved-view-name').value).toBe('Left')
    })
  })
})
