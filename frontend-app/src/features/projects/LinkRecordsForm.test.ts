import '../../../../frontend/js/research-links.js'
import { createApp, nextTick, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { beginOpening, dismissDialogInnerLayer, hideDialogs, isDialogDirty, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import LinkRecordsDialog from './LinkRecordsDialog.vue'
import { LINK_RECORDS_MODAL, linkRequest } from './link-records'
import type { PickerItem } from './picker'
import { flush } from './test-support/page'

const work = (id: string, label: string, detail = ''): PickerItem =>
  ({ id, label, detail, kind: 'Work', pickType: 'work', haystack: `${label} ${detail}` })
const passage = (id: string): PickerItem => ({ id, label: `Quote ${id}`, detail: '', kind: 'p. 3', pickType: 'passage', haystack: id })

let app: ReturnType<typeof createApp>
let host: HTMLElement
const linked = ref<ReadonlySet<string>>(new Set())
const link = vi.fn<(item: PickerItem) => Promise<string | null>>()
const passages = vi.fn(async () => ({ items: [passage('PS-1')], unread: false }))

const field = () => host.querySelector<HTMLInputElement>('#link-records-search')!
const names = () => [...host.querySelectorAll('.link-row__name')].map((name) => name.textContent)
const box = (key: string) => host.querySelector<HTMLInputElement>(`[data-key="${key}"] input`)!
const button = (name: 'chosen' | 'link') => host.querySelector<HTMLButtonElement>(`[data-link-records="${name}"]`)!
const linkedIds = () => link.mock.calls.map(([item]) => item.id)

async function search(text: string): Promise<void> {
  field().value = text
  field().dispatchEvent(new Event('input'))
  await nextTick()
}
async function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}): Promise<void> {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  await flush()
}

beforeEach(async () => {
  link.mockReset().mockResolvedValue(null)
  linked.value = new Set()
  vi.stubGlobal('closeModals', vi.fn())
  host = document.body.appendChild(document.createElement('div'))
  app = createApp(LinkRecordsDialog)
  app.mount(host)
  linkRequest.value = {
    title: 'Link records', context: 'Who paid?', linked: () => linked.value, link, passages,
    items: [work('W-1', 'Harbour towns', 'Marin · 1988'), work('W-2', 'Harbour towns', 'Novak · 1994'), work('W-3', 'Salt roads')],
  }
  showDialog(LINK_RECORDS_MODAL)
  await nextTick()
  beginOpening(LINK_RECORDS_MODAL)
  await flush()
})
afterEach(() => {
  app.unmount()
  host.remove()
  resetDialogsForTest()
  linkRequest.value = null
  vi.unstubAllGlobals()
})

it('tells files with one title apart and links the one that Enter takes', async () => {
  expect(document.activeElement).toBe(field())
  await press(field(), 'Enter')
  expect(link).not.toHaveBeenCalled()
  const marked = () => [...host.querySelectorAll('.link-row')].flatMap((row, at) => row.querySelector('.link-row__enter') ? [at] : [])
  expect(marked()).toEqual([])
  await search('harbour')
  expect(marked()).toEqual([0])
  await search('novak')
  expect(names()).toEqual(['Harbour towns'])
  expect(host.querySelector('.link-row')!.textContent).toContain('Novak · 1994')
  await press(field(), 'Enter')
  expect(linkedIds()).toEqual(['W-2'])
  expect(window.closeModals).toHaveBeenCalled()
})

it('keeps the choice while the search changes, lists it, and links all of it', async () => {
  await search('harbour')
  await press(field(), 'ArrowDown')
  expect(document.activeElement).toBe(box('work:W-1'))
  box('work:W-1').click()
  await search('salt')
  await press(field(), 'Enter')
  expect(link).not.toHaveBeenCalled()
  await press(field(), 'Enter')
  expect(button('link').textContent).toContain('Link 2 records')
  expect(isDialogDirty(LINK_RECORDS_MODAL)).toBe(true)
  button('chosen').click()
  await flush()
  expect(names()).toEqual(['Harbour towns', 'Salt roads'])
  expect(dismissDialogInnerLayer(LINK_RECORDS_MODAL)).toBe(true)
  await flush()
  expect(names()).toEqual(['Salt roads'])
  await press(field(), 'Enter', { ctrlKey: true })
  expect(linkedIds()).toEqual(['W-1', 'W-3'])
})

it('stays busy with its own records when an earlier opening finishes', async () => {
  const done: ((reason: string | null) => void)[] = []
  link.mockImplementation(() => new Promise((resolve) => { done.push(resolve) }))
  const reopen = async (): Promise<void> => {
    const request = linkRequest.value!
    hideDialogs()
    await flush()
    linkRequest.value = { ...request }
    showDialog(LINK_RECORDS_MODAL)
    beginOpening(LINK_RECORDS_MODAL)
    await flush()
  }
  const linkSalt = async (): Promise<void> => {
    await search('salt')
    await press(field(), 'Enter')
  }
  await linkSalt()
  await reopen()
  await linkSalt()
  expect(link).toHaveBeenCalledTimes(2)
  await search('')
  done[0]!(null)
  await flush()
  expect(box('work:W-1').disabled).toBe(true)
  done[1]!(null)
  await flush()
  expect(window.closeModals).toHaveBeenCalledTimes(1)
})

it('loses nothing on a close while no record is chosen', async () => {
  await search('salt')
  expect(isDialogDirty(LINK_RECORDS_MODAL)).toBe(false)
})

it('asks before a close loses a choice that the list does not show', async () => {
  host.querySelector<HTMLButtonElement>('.link-row__passages')!.click()
  await flush()
  box('passage:PS-1').click()
  await flush()
  host.querySelector<HTMLButtonElement>('.link-records__inside button')!.click()
  await flush()
  expect(host.querySelector('.link-row--chosen')).toBeNull()
  expect(isDialogDirty(LINK_RECORDS_MODAL)).toBe(true)
  button('chosen').click()
  await flush()
  box('passage:PS-1').click()
  await flush()
  expect(isDialogDirty(LINK_RECORDS_MODAL)).toBe(false)
})

it('says that the records are being linked', async () => {
  let answer = (_: null) => {}
  link.mockReturnValue(new Promise((resolve) => { answer = resolve }))
  box('work:W-1').click()
  await nextTick()
  button('link').click()
  await nextTick()
  expect([button('link').textContent!.trim(), button('link').getAttribute('aria-busy')]).toEqual(['Linking…', 'true'])
  answer(null)
  await flush()
})

it('marks what is linked already, and does not take it again', async () => {
  linked.value = new Set(['work:W-1'])
  await search('harbour')
  expect(box('work:W-1').disabled).toBe(true)
  expect(host.querySelector('[data-key="work:W-1"]')!.textContent).toContain('Linked')
  await press(field(), 'Enter')
  expect(linkedIds()).toEqual(['W-2'])
})

it('names the record that was not linked, and keeps only that one chosen', async () => {
  link.mockImplementation(async (item) => {
    if (item.id === 'W-2') return 'It is gone.'
    linked.value = new Set([...linked.value, `work:${item.id}`])
    return null
  })
  for (const id of ['W-1', 'W-2', 'W-3']) box(`work:${id}`).click()
  await nextTick()
  button('link').click()
  await flush()
  expect(host.querySelector('.prks-inline-message--error')!.textContent).toBe('“Harbour towns” was not linked. It is gone.')
  expect(window.closeModals).not.toHaveBeenCalled()
  expect(button('link').textContent).toContain('Link 1 record')
  expect(box('work:W-2').checked && !box('work:W-2').disabled).toBe(true)
})

it('chooses a Passage of a file beside the file, and comes back to the search', async () => {
  await search('salt')
  passages.mockRejectedValueOnce(new Error('offline'))
  box('work:W-3').click()
  host.querySelector<HTMLButtonElement>('.link-row__passages')!.click()
  await flush()
  expect(host.textContent).toContain('Could not load choices.')
  host.querySelector<HTMLButtonElement>('.prks-inline-message--error button')!.click()
  await flush()
  expect(names()).toEqual(['Quote PS-1'])
  box('passage:PS-1').click()
  expect(dismissDialogInnerLayer(LINK_RECORDS_MODAL)).toBe(true)
  await flush()
  expect(field().value).toBe('salt')
  expect(document.activeElement).toBe(host.querySelector('.link-row__passages'))
  button('link').click()
  await flush()
  expect(linkedIds()).toEqual(['W-3', 'PS-1'])
  expect(dismissDialogInnerLayer(LINK_RECORDS_MODAL)).toBe(false)
})
