import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, ref } from 'vue'

vi.mock('../projects/records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/records')>()),
  readProjectReferences: async () => [],
  effectiveProjectReferences: () => [],
}))
import HighlightInsert from './HighlightInsert.vue'
import { highlightsRecordKey, resetHighlightsPanelForTests, syncHighlightsPanel } from './session'

const pane = { tabId: 'main', getEntity: () => null }
const text = ref('')
let page: VueWrapper
let shown: (string | null)[]

function open(plain = false, maxlength?: number): HTMLTextAreaElement {
  page = mount(defineComponent({
    provide: { [highlightsRecordKey as symbol]: computed(() => ({ type: 'argument', id: 'A-1' })) },
    render: () => h('form', [
      h('textarea', { value: text.value, maxlength, onInput: (event: Event) => { text.value = (event.target as HTMLTextAreaElement).value } }),
      h(HighlightInsert, { text: text.value, name: 'Main text', plain }),
      h('input', { id: 'other' }),
      h('button', { id: 'menu', type: 'button', 'aria-expanded': 'true' }),
    ]),
  }), { attachTo: document.body })
  return page.find('textarea').element
}
async function show(): Promise<void> {
  await page.find('[data-prks-role="insert-highlight"]').trigger('click')
  await flushPromises()
}
const press = (role: string) => document.querySelector<HTMLElement>(`#panel-highlights [data-prks-role="${role}"]`)!.click()

beforeEach(() => {
  text.value = ''
  shown = []
  document.body.innerHTML = '<div id="right-panel"><div id="panel-highlights"></div></div>'
  window.prksContextFromElement = () => pane
  window.prksToggleRightPanelOverlay = vi.fn()
  window.prksShowHighlightsForField = (tabId) => {
    shown.push(tabId)
    syncHighlightsPanel(tabId ? pane : null, !!tabId)
  }
  window.prksOfflineReadEntity = async () => ({
    source: 'server',
    value: { total: 1, works: [], highlights: [{
      id: 'a', work_id: 'W-2', type: '9', page_index: 4, page_label: 'ix', chapter: null, color: '#ffcd45', meaning: '', comment: 'Mine',
      text: 'Marked [here]', text_state: 'read',
    }] },
  })
})
afterEach(() => {
  page.unmount()
  resetHighlightsPanelForTests()
  document.body.className = ''
})

it('puts the quote at the end of an untouched text and says so until the text changes', async () => {
  text.value = 'Before'
  open()
  await show()
  press('highlight-insert')
  await flushPromises()
  expect(text.value).toBe('Before\n\n> Marked \\[here\\]\n>\n> ([[pdf:a@W-2|p. ix]])\n\n')
  expect(page.find('[data-prks-role="highlight-at-end"]').exists()).toBe(true)
  expect(document.querySelector('#panel-highlights [data-used]')).not.toBeNull()
  text.value = 'Before'
  await flushPromises()
  expect(page.find('[data-prks-role="highlight-at-end"]').exists()).toBe(false)
  expect(document.querySelector('#panel-highlights [data-used]')).toBeNull()
})

it('closes on Escape from the list and from the field, before the form hears it', async () => {
  const field = open()
  const heard = vi.fn()
  field.addEventListener('keydown', heard)
  const escape = (from: Element) => from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await show()
  const search = document.querySelector<HTMLInputElement>('#panel-highlights input')!
  search.focus()
  escape(search)
  expect(shown).toEqual(['main', null])
  expect(document.activeElement).toBe(page.find('[data-prks-role="insert-highlight"]').element)
  await show()
  field.focus()
  escape(field)
  expect(shown).toEqual(['main', null, 'main', null])
  expect(document.activeElement).toBe(field)
  expect(heard).not.toHaveBeenCalled()
  escape(field)
  expect(heard).toHaveBeenCalledOnce()
})

it('closes on Escape from another control of the form, after an open menu there', async () => {
  open()
  const escape = (from: string) => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.querySelector(from)!.dispatchEvent(event)
    return event.defaultPrevented
  }
  await show()
  expect(escape('#menu')).toBe(false)
  expect(shown).toEqual(['main'])
  expect(escape('#other')).toBe(true)
  expect(shown).toEqual(['main', null])
  expect(escape('#other')).toBe(false)
})

it('writes a plain text at the cursor without Markdown', async () => {
  text.value = 'One two'
  const field = open(true)
  field.focus()
  field.setSelectionRange(3, 3)
  await show()
  press('highlight-insert-comment')
  await flushPromises()
  expect(text.value).toBe('One\n\n“Marked [here]” ([[pdf:a@W-2|p. ix]])\n\nMine\n\n two')
  expect(page.find('[data-prks-role="highlight-at-end"]').exists()).toBe(false)
})

it('changes nothing when the field has no room', async () => {
  text.value = 'Full'
  open(true, 10)
  await show()
  press('highlight-insert')
  await flushPromises()
  expect(text.value).toBe('Full')
  expect(document.getElementById('panel-highlights')!.textContent).toContain('too long')
})

it('ends the list when a drawer inserted, and when its field goes away', async () => {
  open()
  await show()
  expect(shown).toEqual(['main'])
  document.body.classList.add('prks-right-panel-open')
  press('highlight-insert')
  expect(shown).toEqual(['main', null])
  document.body.classList.remove('prks-right-panel-open')
  await show()
  page.unmount()
  expect(shown).toEqual(['main', null, 'main', null])
})
