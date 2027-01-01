import '../../../../frontend/js/research-links.js'
import { createApp, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginOpening, dismissDialogInnerLayer, isDialogDirty, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { openFolderLook } from './folder-look'
import LookDialog from './LookDialog.vue'
import { LOOK_MODAL, lookRequest, openLook, type LookOutcome, type LookRequest } from './look-request'
import { lookOf } from './looks'

let app: ReturnType<typeof createApp>
let host: HTMLElement
const save = vi.fn<LookRequest['save']>()
const closeModals = vi.fn()
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 12; turn += 1) await nextTick()
}
const radio = (name: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${name}"]`)!
const search = () => host.querySelector<HTMLInputElement>('input[type="search"]')!
const saveButton = () => host.querySelector<HTMLButtonElement>('[data-prks-role="look-save"]')!
const symbols = () => [...host.querySelectorAll<HTMLInputElement>('.look-form__symbols input[type="radio"]')].map((input) => input.ariaLabel ?? input.getAttribute('aria-label'))

async function type(text: string): Promise<void> {
  search().value = text
  search().dispatchEvent(new Event('input'))
  await flush()
}
async function open(request: Partial<LookRequest> = {}): Promise<void> {
  openLook({ name: 'Epistemology', icon: 'folder', look: { color: '', symbol: '' }, subfolders: 0, save, ...request })
  await flush()
}

beforeEach(() => {
  save.mockReset().mockResolvedValue({ reason: null })
  closeModals.mockReset()
  vi.stubGlobal('closeModals', closeModals)
  vi.stubGlobal('openModal', (id: string) => {
    showDialog(id)
    beginOpening(id)
  })
  host = document.body.appendChild(document.createElement('div'))
  app = createApp(LookDialog)
  app.mount(host)
})
afterEach(() => {
  app.unmount()
  host.remove()
  resetDialogsForTest()
  lookRequest.value = null
  vi.unstubAllGlobals()
})

describe('the window', () => {
  it('opens on the saved choice and closes without a question', async () => {
    await open({ look: { color: 'green', symbol: 'lightbulb' } })
    expect(radio('Green').checked && radio('Light bulb').checked).toBe(true)
    expect(document.activeElement).toBe(radio('Green'))
    expect(isDialogDirty(LOOK_MODAL)).toBe(false)
    expect(host.querySelector('[type="checkbox"]')).toBeNull()
  })

  it('saves a color and a symbol', async () => {
    await open()
    radio('Green').click()
    radio('Light bulb').click()
    await flush()
    expect(isDialogDirty(LOOK_MODAL)).toBe(true)
    saveButton().click()
    await flush()
    expect(save).toHaveBeenCalledWith({ color: 'green', symbol: 'lightbulb' }, false)
    expect(closeModals).toHaveBeenCalled()
  })

  it('removes the choice', async () => {
    await open({ look: { color: 'green', symbol: 'lightbulb' } })
    for (const none of host.querySelectorAll<HTMLInputElement>('input[aria-label="None"]')) none.click()
    await flush()
    saveButton().click()
    await flush()
    expect(save).toHaveBeenCalledWith({ color: '', symbol: '' }, false)
  })

  it('finds symbols by name; Enter takes the first and Escape ends the search', async () => {
    await open()
    await type('micro')
    expect(symbols()).toEqual(['Microphone', 'Microscope'])
    expect(isDialogDirty(LOOK_MODAL)).toBe(false)
    search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    expect(radio('Microphone').checked).toBe(true)
    expect(dismissDialogInnerLayer(LOOK_MODAL)).toBe(true)
    await flush()
    expect(symbols()).toHaveLength(25)
    await type('zzz')
    expect(host.textContent).toContain('No symbol has this name.')
  })

  it('stays open and says why the choice was not saved', async () => {
    save.mockResolvedValue({ reason: 'Try later.' })
    await open()
    radio('Blue').click()
    await flush()
    saveButton().click()
    await flush()
    expect(closeModals).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Try later.')
  })

  it('takes no other choice while it saves', async () => {
    let answer: (outcome: LookOutcome) => void = () => {}
    save.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    await open()
    radio('Blue').click()
    await flush()
    saveButton().click()
    await flush()
    const form = host.querySelector('form')!
    expect(form.hasAttribute('inert')).toBe(true)
    answer({ reason: 'Try later.' })
    await flush()
    expect(form.hasAttribute('inert')).toBe(false)
  })

  it('has nothing to lose when only the subfolders were not saved', async () => {
    save.mockResolvedValue({ reason: 'Not all.', look: { color: 'blue', symbol: '' } })
    await open({ subfolders: 1 })
    radio('Blue').click()
    const subfolders = host.querySelector<HTMLInputElement>('[type="checkbox"]')!
    subfolders.click()
    await flush()
    saveButton().click()
    await flush()
    expect(isDialogDirty(LOOK_MODAL)).toBe(true)
    subfolders.click()
    await flush()
    expect(isDialogDirty(LOOK_MODAL)).toBe(false)
    radio('Green').click()
    await flush()
    expect(isDialogDirty(LOOK_MODAL)).toBe(true)
  })
})

describe('a folder', () => {
  const patch = vi.fn<NonNullable<Window['patchFolder']>>()
  const rows = [{ id: 'A' }, { id: 'B', parent_id: 'A', color: 'blue', symbol: '' }, { id: 'C', parent_id: 'B' }, { id: 'D' }]
  const folder = { id: 'A', title: 'Dissertation', source: { color: 'violet', symbol: '' } }

  beforeEach(() => {
    patch.mockReset().mockResolvedValue()
    vi.stubGlobal('patchFolder', patch)
    vi.stubGlobal('fetchFolders', async () => rows)
    vi.stubGlobal('prksCollectFolderDescendantIds', () => new Set(['B', 'C']))
    vi.stubGlobal('prksShowFolderEdit', vi.fn(async () => undefined))
  })
  const ids = () => patch.mock.calls.map(([id]) => id)

  it('does not open over the page that the user went to while the folders were read', async () => {
    lookRequest.value = null
    let shows = true
    const opening = openFolderLook(folder, () => shows)
    shows = false
    await opening
    expect(lookRequest.value).toBeNull()
  })

  it('changes only what was chosen, against what the user saw', async () => {
    await openFolderLook(folder, () => true)
    await flush()
    radio('Globe').click()
    await flush()
    saveButton().click()
    await flush()
    expect(patch.mock.calls).toEqual([['A', { symbol: 'globe' }, { shown: { color: 'violet', symbol: '' } }]])
  })

  it('replaces a color from another device only on a second Save', async () => {
    patch.mockRejectedValueOnce(Object.assign(new Error('Changed elsewhere.'), { code: 'changed_elsewhere', field: 'color', current: 'blue' }))
    await openFolderLook(folder, () => true)
    await flush()
    radio('Green').click()
    await flush()
    saveButton().click()
    await flush()
    expect(host.textContent).toContain('Changed elsewhere.')
    saveButton().click()
    await flush()
    expect(patch.mock.calls.at(-1)).toEqual(['A', { color: 'green' }, { shown: { color: 'blue', symbol: '' } }])
    expect(closeModals).toHaveBeenCalled()
  })

  it('gives its look to every folder below it when asked to', async () => {
    const changed = vi.fn()
    vi.stubGlobal('prksPins', { changed })
    await openFolderLook(folder, () => true)
    await flush()
    expect(host.textContent).toContain('Use for 2 subfolders too')
    host.querySelector<HTMLInputElement>('[type="checkbox"]')!.click()
    await flush()
    patch.mockImplementation(async (id) => { if (id === 'C') throw new Error('busy') })
    saveButton().click()
    await flush()
    expect(ids()).toEqual(['A', 'B', 'C'])
    expect(patch.mock.calls[1]![1]).toEqual({ color: 'violet', symbol: '' })
    expect(changed.mock.calls).toEqual([[{ type: 'folder', id: 'B', color: 'violet', symbol: '' }]])
    expect(patch.mock.calls[1]![2]).toEqual({ shown: { color: 'blue', symbol: '' } })
    expect(host.textContent).toContain('1 subfolder could not be changed.')
    expect(closeModals).not.toHaveBeenCalled()
    // Somebody changes the folder that was saved.
    patch.mockImplementation(async (id, _look, options) => {
      if (id === 'B' && options?.shown?.color === 'violet') throw Object.assign(new Error('Changed'), { code: 'changed_elsewhere' })
    })
    saveButton().click()
    await flush()
    expect(host.textContent).toContain('1 subfolder was changed elsewhere and keeps its own look.')
    patch.mockClear()
    saveButton().click()
    await flush()
    expect(ids()).toEqual(['A', 'C'])
    expect(closeModals).toHaveBeenCalled()
  })

  it('can be used again after a save that broke', async () => {
    window.prksShowFolderEdit = async () => { throw new Error('gone') }
    await openFolderLook(folder, () => true)
    await flush()
    radio('Green').click()
    await flush()
    saveButton().click()
    await flush()
    expect(host.textContent).toContain('could not be saved')
    expect(host.querySelector('form')!.inert).toBeFalsy()
  })
})

it('knows only the names of the app', () => {
  expect(lookOf({ color: 'red;}', symbol: 'skull' })).toEqual({ color: '', symbol: '' })
  expect(lookOf(null)).toEqual({ color: '', symbol: '' })
})
