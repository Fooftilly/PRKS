import '../../../../frontend/js/research-links.js'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import { dragEnd, dropOn, fireDrag, flushAnimationFrames, installRafController, restoreRafController } from '../../workspace-dnd/pragmatic-harness'
import FolderTree from '../folder-library/FolderTree.vue'
import { readOnly } from '../library-role/role'
import { hideMessage, message } from '../undo/undo'
import FolderDragLabel from './FolderDragLabel.vue'
import { OPEN_FOLDER_MS } from './folder-drag'

enableAutoUnmount(afterEach)

const folders = [
  { id: 'here', title: 'Philosophy', parent_id: null, child_count: 0, work_count: 2 },
  { id: 'there', title: 'Linguistics', parent_id: null, child_count: 1, work_count: 0 },
  { id: 'child', title: 'Phonology', parent_id: 'there', child_count: 0, work_count: 0 },
]
const toggle = vi.fn()
const move = vi.fn(async (): Promise<unknown> => undefined)
const exit = vi.fn()
const submit = vi.fn(async (): Promise<{ ok: boolean, stale: boolean, error?: string }> => ({ ok: true, stale: false }))
let selected: string[] | null
let state: string

beforeEach(() => {
  installRafController()
  selected = null
  state = 'online'
  Object.assign(window, {
    prksContextFromElement: () => ({ tabId: 'T-1', lastResolvedRoute: { name: 'folder-detail', params: { folderId: 'here' } } }),
    prksWorkSelectionIsActive: () => !!selected,
    prksWorkSelectionGetIds: () => selected ?? [],
    prksWorkSelectionSubmitPayload: submit,
    prksWorkSelectionExit: exit,
    patchWorkFolder: move,
    prksOfflineRuntimeState: () => state,
    prksRepaintAfterUndo: vi.fn(),
  })
  mount(defineComponent({
    render: () => [
      h(FolderTree, { variant: 'detail', folders, selectedId: 'here', onToggle: toggle }),
      ...['W-1', 'W-2', 'W-3'].map((id) => h(PrksWorkCard, { work: { id, title: `File ${id}` } })),
      h(FolderDragLabel),
    ],
  }), { attachTo: document.body })
})
afterEach(() => {
  dragEnd()
  restoreRafController()
  vi.useRealTimers()
  vi.clearAllMocks()
  readOnly.value = false
  hideMessage()
  for (const name of ['prksContextFromElement', 'prksWorkSelectionIsActive', 'prksWorkSelectionGetIds', 'prksWorkSelectionSubmitPayload',
    'prksWorkSelectionExit', 'patchWorkFolder', 'prksOfflineRuntimeState', 'prksRepaintAfterUndo'] as const) delete window[name]
})

const link = (id: string) => document.querySelector<HTMLElement>(`[data-work-id="${id}"] .work-card__link`)!
const row = (id: string) => document.querySelector<HTMLElement>(`.prks-folder-tree__row[data-folder-id="${id}"]`)!
const label = () => [...document.querySelectorAll('[data-prks-role="files-drag"] .prks-files-drag__text > div')].map((el) => el.textContent.trim())
const dimmed = () => [...document.querySelectorAll<HTMLElement>('.is-dragged')].map((el) => el.dataset.workId)
const settled = async () => { for (let n = 0; n < 5; n += 1) await nextTick() }

async function hold(id: string, over: string): Promise<void> {
  fireDrag('dragstart', link(id), { clientX: 3, clientY: 4 })
  flushAnimationFrames(1)
  fireDrag('dragenter', row(over), { clientX: 30, clientY: 40 })
  await nextTick()
}

describe('files dragged to a folder of the tree', () => {
  it('moves the one file and marks its new folder', async () => {
    await hold('W-1', 'there')
    expect(label()).toEqual(['File W-1', 'Move to Linguistics'])
    expect(document.querySelector<HTMLElement>('[data-prks-role="files-drag"]')!.style.transform).toBe('translate(42px, 52px)')
    expect(dimmed()).toEqual(['W-1'])
    expect(row('there').classList.contains('takes-files')).toBe(true)
    dropOn(row('there'), 30, 40)
    await settled()
    expect(move).toHaveBeenCalledExactlyOnceWith('W-1', 'there', expect.any(Function), 'Linguistics', true)
    expect(submit).not.toHaveBeenCalled()
    expect([label(), dimmed(), document.querySelector('.takes-files')]).toEqual([[], [], null])
  })

  it('moves all selected files with a selected card, and another card alone', async () => {
    selected = ['W-1', 'W-2']
    await hold('W-2', 'there')
    expect(label()).toEqual(['2 files', 'Move to Linguistics'])
    expect(dimmed()).toEqual(['W-1', 'W-2'])
    submit.mockResolvedValueOnce({ ok: false, stale: false, error: 'The folder is gone.' })
    dropOn(row('there'), 30, 40)
    await settled()
    expect(submit).toHaveBeenCalledExactlyOnceWith({ work_ids: ['W-1', 'W-2'], action: 'move_folder', folder_id: 'there' }, { folder: 'Linguistics' })
    expect(message.text).toBe('The folder is gone.')
    dragEnd()
    await hold('W-3', 'there')
    expect(label()[0]).toBe('File W-3')
  })

  it('says why a folder takes nothing', async () => {
    await hold('W-1', 'here')
    expect(label()).toEqual(['File W-1', 'Already in this folder'])
    expect(row('here').classList.contains('takes-files')).toBe(false)
    dropOn(row('here'), 30, 40)
    dragEnd()
    state = 'offline'
    selected = ['W-1', 'W-2']
    await hold('W-1', 'there')
    expect(label()[1]).toBe('Connect to PRKS to move several files.')
    dropOn(row('there'), 30, 40)
    await settled()
    expect(move).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('takes selected files of another page along to the folder of the dragged one', async () => {
    const page = { tabId: 'T-1', root: document.body, lastResolvedRoute: { name: 'folder-detail', params: { folderId: 'here' } } }
    window.prksContextFromElement = () => page
    window.prksWorkListsIn = () => [{ works: () => [{ id: 'W-1' }] }] as unknown as ReturnType<NonNullable<typeof window.prksWorkListsIn>>
    selected = ['W-1', 'W-2']
    await hold('W-1', 'here')
    expect(label()).toEqual(['2 files', 'Move to Philosophy'])
    dropOn(row('here'), 30, 40)
    await settled()
    expect(submit).toHaveBeenCalledOnce()
    dragEnd()
    selected = ['W-1']
    await hold('W-1', 'here')
    expect(label()[1]).toBe('Already in this folder')
    delete window.prksWorkListsIn
  })

  it('marks one row when two trees show the folder', async () => {
    mount(FolderTree, { props: { variant: 'detail', folders, selectedId: 'here' }, attachTo: document.body })
    await hold('W-1', 'there')
    expect(document.querySelectorAll('.prks-folder-tree__row[data-folder-id="there"]')).toHaveLength(2)
    expect([...document.querySelectorAll('.takes-files')]).toEqual([row('there')])
  })

  it('changes nothing for a file that is in the folder already', async () => {
    window.prksContextFromElement = () => ({ tabId: 'T-1', lastResolvedRoute: { name: 'recent', params: {} } })
    await hold('W-1', 'here')
    expect(label()[1]).toBe('Move to Philosophy')
    move.mockResolvedValueOnce(false)
    dropOn(row('here'), 30, 40)
    await settled()
    expect(window.prksRepaintAfterUndo).not.toHaveBeenCalled()
  })

  it('ends the selection when its one file moved, and keeps that of other files', async () => {
    selected = ['W-1']
    await hold('W-2', 'there')
    dropOn(row('there'), 30, 40)
    await settled()
    expect(exit).not.toHaveBeenCalled()
    dragEnd()
    await hold('W-1', 'there')
    dropOn(row('there'), 30, 40)
    await settled()
    expect(move).toHaveBeenCalledTimes(2)
    expect(exit).toHaveBeenCalledOnce()
  })

  it('opens a closed folder after a short rest', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await hold('W-1', 'there')
    vi.advanceTimersByTime(OPEN_FOLDER_MS - 1)
    expect(toggle).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(toggle).toHaveBeenCalledExactlyOnceWith('there')
    fireDrag('dragenter', row('here'), { clientX: 30, clientY: 10 })
    flushAnimationFrames(1)
    vi.advanceTimersByTime(OPEN_FOLDER_MS)
    expect(toggle).toHaveBeenCalledOnce()
  })

  it('leaves the cards alone for a finger and for a Reader', async () => {
    link('W-1').dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { pointerType: 'touch' }))
    await hold('W-1', 'there')
    expect(label()).toEqual([])
    dragEnd()
    readOnly.value = true
    await hold('W-2', 'there')
    expect(label()).toEqual([])
  })
})
