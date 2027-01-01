import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'

vi.mock('../projects/records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/records')>()),
  readProjectReferences: async () => [],
  effectiveProjectReferences: () => [],
}))
import { resetHighlightsPanelForTests, showHighlightsFor, syncHighlightsPanel } from './session'

const list = {
  total: 1,
  works: [],
  highlights: [{
    id: 'a', work_id: 'W-2', type: '9', page_index: 4, page_label: '', chapter: null, color: '#ffcd45', meaning: '', comment: '',
    text: 'Marked', text_state: 'read', revision: 1,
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
  window.prksCloseDetailsOverlay = vi.fn()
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
  expect(window.prksCloseDetailsOverlay).toHaveBeenCalledOnce()
  expect(atEnd).not.toHaveBeenCalled()
  window.prksInsertNoteParagraphs = () => 'end'
  insert().click()
  expect(atEnd).toHaveBeenCalledOnce()
})

it('writes into the note of the focused pane while a field of another pane is open', async () => {
  const element = document.body.appendChild(document.createElement('textarea'))
  showHighlightsFor({
    tabId: 'side', element, opener: () => null, record: { type: 'argument', id: 'A-1' }, name: 'Main text', plain: false,
    text: ref(''), placed: () => false, inserted: vi.fn(),
  })
  window.prksInsertNoteParagraphs = vi.fn(() => 'caret' as const)
  syncHighlightsPanel(pane, true)
  await flushPromises()
  insert().click()
  expect(window.prksInsertNoteParagraphs).toHaveBeenCalledOnce()
  expect(element.value).toBe('')
  syncHighlightsPanel({ tabId: 'side' }, true)
  await flushPromises()
  insert().click()
  expect(element.value).toContain('> Marked')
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
  expect(window.prksCloseDetailsOverlay).toHaveBeenCalledOnce()
})
