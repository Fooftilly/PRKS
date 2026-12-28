import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../projects/records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/records')>()),
  readProjectReferences: async () => [],
  effectiveProjectReferences: () => [],
}))
import { resetHighlightsPanelForTests, syncHighlightsPanel } from './session'

const list = {
  total: 1,
  works: [],
  highlights: [{
    id: 'a', work_id: 'W-2', type: '9', page_index: 4, page_label: '', color: '#ffcd45', meaning: '', comment: '',
    text: 'Marked', text_state: 'read',
  }],
}
let note: string
const workspace = document.createElement('div')
const pane = {
  tabId: 'main',
  getEntity: () => ({ id: 'W-1', folder_id: null }),
  getResource: (name: string) => (name === 'workNotes' ? { editor: { value: () => note } } : null),
  query: () => workspace,
}
const insert = () => document.querySelector<HTMLElement>('[data-prks-role="highlight-insert"]')!
const open = () => document.querySelector<HTMLElement>('[data-prks-role="highlight-open"]')!

beforeEach(() => {
  note = ''
  document.body.innerHTML = '<div id="panel-highlights"></div>'
  window.prksOfflineReadEntity = async () => ({ value: list, source: 'server' })
  window.prksToggleRightPanelOverlay = vi.fn()
  window.prksShowHighlightBeside = vi.fn(async () => undefined)
})
afterEach(resetHighlightsPanelForTests)

it('puts the quote into the note of the pane and tells when it went to the end', async () => {
  const atEnd = vi.fn()
  workspace.addEventListener('prks:work-notes-at-end', atEnd)
  window.prksInsertNoteParagraphs = vi.fn(() => 'caret' as const)
  syncHighlightsPanel(pane, true)
  await flushPromises()
  insert().click()
  expect(window.prksInsertNoteParagraphs).toHaveBeenCalledWith(pane, '> Marked\n>\n> ([[pdf:a@W-2|p. 5]])')
  expect(window.prksToggleRightPanelOverlay).toHaveBeenCalledWith(false)
  expect(atEnd).not.toHaveBeenCalled()
  window.prksInsertNoteParagraphs = () => 'end'
  insert().click()
  expect(atEnd).toHaveBeenCalledOnce()
})

it('follows the text of the note of its own pane', async () => {
  syncHighlightsPanel(pane, true)
  await flushPromises()
  const tell = async (tabId: string) => {
    document.dispatchEvent(new CustomEvent('prks:work-notes-text', { detail: { tabId } }))
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  note = '[[pdf:a|x]]'
  await tell('other')
  expect(document.querySelector('[data-used]')).toBeNull()
  await tell('main')
  expect(document.querySelector('[data-used]')).not.toBeNull()
  note = ''
  await tell('main')
  expect(document.querySelector('[data-used]')).toBeNull()
})

it('opens the sentence beside the note, or in a tab in the background', async () => {
  window.prksWorkspaceNavigationIntent = (event) => (event.ctrlKey ? 'background' : 'current')
  syncHighlightsPanel(pane, true)
  await flushPromises()
  open().click()
  open().dispatchEvent(new MouseEvent('click', { ctrlKey: true, bubbles: true }))
  const place = { id: 'a', workId: 'W-2', pageIndex: 4 }
  expect(vi.mocked(window.prksShowHighlightBeside!).mock.calls).toEqual([[place, pane, 'current'], [place, pane, 'background']])
  expect(window.prksToggleRightPanelOverlay).toHaveBeenCalledOnce()
})
