import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick, shallowRef } from 'vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import { workMenu } from '../../components/work-menu'
import { readOnly } from '../library-role/role'
import WorkMenu from './WorkMenu.vue'
import { changeStatus, noteLink, openFile, openSheet, type FileSheet } from './actions'

const setWorkStatus = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../work/work-status', () => ({ setWorkStatus }))
const saveValue = vi.hoisted(() => vi.fn())
vi.mock('../undo/save', () => ({ saveValue }))

enableAutoUnmount(afterEach)

const works = [
  { id: 'W-1', title: 'Harbours', status: 'Planned', doc_type: 'book' },
  { id: 'W-2', title: 'Salt roads', status: 'Not Started', doc_type: 'book' },
]

const fileOn = (wrapper: ReturnType<typeof page>) => ({
  id: 'W-1', title: 'Harbours', href: '#/works/W-1', status: 'Planned', work: works[0]!,
  card: wrapper.get('[data-work-id="W-1"]').element as HTMLElement,
})

function page() {
  return mount({ render: () => [h('div', { class: 'prks-tab-root' }, works.map((work) => h(PrksWorkCard, { work }))), h(WorkMenu)] }, {
    attachTo: document.body,
  })
}

const entries = () => [...document.querySelectorAll<HTMLElement>('#prks-work-menu [data-work-menu]')]
  .map((item) => item.dataset.workMenu)
const entry = (id: string) => document.querySelector<HTMLElement>(`[data-work-menu="${id}"]`)!

async function choose(id: string): Promise<void> {
  entry(id).click()
  await vi.waitFor(() => expect(document.querySelector('#prks-work-menu')).toBeNull())
  await new Promise((resolve) => setTimeout(resolve))
  await flushPromises()
}

async function settle(): Promise<void> {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve))
}

beforeEach(() => {
  vi.stubGlobal('prksWorkspaceSplitFits', () => true)
  vi.stubGlobal('prksWorkSelectionIsSupportedRoute', () => true)
})

afterEach(() => {
  workMenu.value = null
  readOnly.value = false
  setWorkStatus.mockClear()
  vi.unstubAllGlobals()
})

describe('the menu of a file card', () => {
  it('has its groups in one order, and gives the focus back to the card', async () => {
    const wrapper = page()
    await wrapper.findAll('.work-card__menu-btn')[1]!.trigger('click')
    await settle()
    expect(entries()).toEqual([
      'open', 'new-tab', 'beside', 'status', 'folder', 'project', 'tags', 'citation', 'link', 'select', 'delete',
    ])
    expect(document.querySelectorAll('#prks-work-menu [role="separator"]')).toHaveLength(3)
    expect(document.getElementById('prks-work-menu')!.hasAttribute('aria-labelledby')).toBe(false)
    expect(wrapper.findAll('.work-card__menu-btn').map((button) => button.attributes('aria-expanded'))).toEqual(['false', 'true'])
    const button = wrapper.findAll('.work-card__menu-btn')[1]!
    await button.trigger('pointerdown')
    await button.trigger('click')
    expect(workMenu.value).toBeNull()
    await settle()
    await button.trigger('pointerdown')
    await button.trigger('click')
    await settle()
    expect(workMenu.value?.id).toBe('W-2')
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await vi.waitFor(() => expect(document.activeElement).toBe(wrapper.findAll('.work-card__link')[1]!.element))
    expect(workMenu.value).toBeNull()
  })

  it('leaves out what cannot be used: changes for a Reader, a second pane, Select', async () => {
    readOnly.value = true
    vi.stubGlobal('prksWorkspaceSplitFits', () => false)
    vi.stubGlobal('prksWorkSelectionIsSupportedRoute', () => false)
    const wrapper = page()
    await wrapper.get('.work-card__link').trigger('keydown', { key: 'F10', shiftKey: true })
    await settle()
    expect(entries()).toEqual(['open', 'new-tab', 'citation', 'link'])
  })

  it('saves a status and keeps the focus on the card, or on the one that took its place', async () => {
    const wrapper = page()
    let removed = false
    vi.stubGlobal('prksRepaintAfterUndo', async () => {
      if (removed) wrapper.element.parentElement!.querySelector('[data-work-id="W-1"]')!.remove()
      else (document.activeElement as HTMLElement).blur()
    })
    for (const focused of ['W-1', 'W-2']) {
      await wrapper.get('[data-work-id="W-1"] .work-card__link').trigger('keydown', { key: 'ContextMenu' })
      await settle()
      entry('status').click()
      await settle()
      const choice = document.querySelector<HTMLElement>('[data-work-menu-status="Completed"]')!
      expect(document.querySelector('[data-work-menu-status][aria-checked="true"]')?.textContent).toContain('Planned')
      choice.click()
      await vi.waitFor(() => expect(document.activeElement?.closest<HTMLElement>('[data-work-id]')?.dataset.workId).toBe(focused))
      removed = true
    }
    expect(setWorkStatus).toHaveBeenCalledWith('W-1', 'Completed', expect.objectContaining({ shown: expect.any(Function) }))
  })

  it('reads the list again when the status changed elsewhere, so that the next choice counts', async () => {
    setWorkStatus.mockResolvedValueOnce(false)
    const repaint = vi.fn(async () => {})
    vi.stubGlobal('prksRepaintAfterUndo', repaint)
    await changeStatus(fileOn(page()), 'Completed')
    expect(repaint).toHaveBeenCalledOnce()
  })

  it('says which tags are saved when a later one fails', async () => {
    const sheet = vi.fn<(file: FileSheet, kind: string) => void>()
    vi.stubGlobal('prksWorkSelectionOpenFileSheet', sheet)
    openSheet(fileOn(page()), 'tags')
    saveValue.mockResolvedValueOnce('same').mockRejectedValueOnce(new Error('busy'))
    const saved = vi.fn()
    const changes = ['T-1', 'T-2'].map((id) => ({ tag: { id, name: id }, present: true }))
    await expect(sheet.mock.lastCall![0].saveTags(changes, saved)).rejects.toThrow()
    expect(saved.mock.calls).toEqual([[changes[0]!.tag, true]])
  })

  it('closes with its card, and gives the focus to the card that took its place', async () => {
    const list = shallowRef(works.map((work) => ({ work, key: work.id })))
    mount({ render: () => [h('div', { class: 'prks-tab-root' }, list.value.map(({ work, key }) => h(PrksWorkCard, { work, key }))), h(WorkMenu)] }, { attachTo: document.body })
    document.querySelector<HTMLElement>('[data-work-id="W-1"] .work-card__menu-btn')!.click()
    await settle()
    expect(document.querySelector('#prks-work-menu')).not.toBeNull()
    list.value = works.map((work) => ({ work, key: `again-${work.id}` }))
    await vi.waitFor(() => expect(document.querySelector('#prks-work-menu')).toBeNull())
    await settle()
    expect(document.activeElement).toBe(document.querySelector('[data-work-id="W-1"] .work-card__link'))
  })

  it('opens a search result at its match in a new tab and beside', async () => {
    const expected = vi.fn()
    vi.stubGlobal('prksExpectPlaceOfLink', expected)
    vi.stubGlobal('prksWorkspaceNavigate', async (_hash: string, options: { onTab?: (id: string) => void }) => {
      options.onTab?.('beside')
      return { id: 'behind' }
    })
    const file = fileOn(page())
    openFile(file, 'new-tab')
    openFile(file, 'tile')
    await flushPromises()
    expect(expected.mock.calls.map(([card, tab, waits]) => [card === file.card, tab, waits]))
      .toEqual([[true, 'beside', true], [true, 'behind', true]])
  })

  it('opens the sheets of Select mode with the tags that the file has', async () => {
    const sheet = vi.fn<(file: FileSheet, kind: string) => void>()
    vi.stubGlobal('prksWorkSelectionOpenFileSheet', sheet)
    vi.stubGlobal('prksReadWorkTagOptions', async () => ({ value: { assigned: [{ tag_id: 'T-1' }], known_absent: {} } }))
    vi.stubGlobal('prksEffectiveWorkTags', (work: { tags: object[] }) => [...work.tags, { id: 'T-2' }])
    const wrapper = page()
    await wrapper.get('.work-card__menu-btn').trigger('click')
    await settle()
    await choose('tags')
    const [file, kind] = sheet.mock.lastCall!
    expect([file.id, kind]).toEqual(['W-1', 'tags'])
    expect([...await file.readTags()]).toEqual(['T-1', 'T-2'])
  })
})

describe('the link of a note to a file', () => {
  it('keeps a title that would end the link inside it', () => {
    expect(noteLink({ id: 'W-1', title: 'On [some] | roads\nnorth' })).toBe('[[work:W-1|On (some) / roads north]]')
    expect(noteLink({ id: 'W-1', title: 'On `roads`' })).toBe("[[work:W-1|On 'roads']]")
  })
})
