import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { assessDetailEditLeave, detailEditOwnerKey } from '../detail-edit-leave'
import { highlightsRecordKey } from '../highlights/session'
import ResearchTextEditor from './ResearchTextEditor.vue'
import { useTextEdit, type AskText } from './text-edit'

const owner = { tabId: 'main', ui: { conceptEditing: false } }
const generation = ref(1)
let page: VueWrapper
let edit: (work: (ask: AskText) => Promise<void>) => Promise<void>

beforeEach(() => {
  owner.ui.conceptEditing = false
  page = mount(defineComponent({
    setup() {
      const { state, run, save, cancel, inFocusedPane } = useTextEdit({
        flag: 'conceptEditing', generation: () => generation.value, discardMessage: () => 'Discard?', opener: () => null,
      })
      edit = run
      return () => state.open ? h(ResearchTextEditor, {
        state, label: 'Definition', headingId: 'h', help: 'Markdown', mayFocus: inFocusedPane, modelValue: state.draft,
        'onUpdate:modelValue': (text: string) => { state.draft = text }, onSave: save, onCancel: cancel,
      }) : h('p', 'Text')
    },
  }), { attachTo: document.body, global: { provide: { [detailEditOwnerKey as symbol]: owner, [highlightsRecordKey as symbol]: ref({ type: 'concept', id: 'C-1' }) } } })
})
afterEach(() => page.unmount())

it('keeps the draft in the page over a save that did not land', async () => {
  const answers: (string | null)[] = []
  let land = (): void => undefined
  const done = edit(async (ask) => {
    answers.push(await ask({ defaultValue: 'Old' }))
    await new Promise<void>((resolve) => { land = resolve })
    answers.push(await ask({ defaultValue: 'New', message: 'Changed elsewhere.', unsaved: true }))
  })
  await flushPromises()
  expect(document.activeElement).toBe(page.find('textarea').element)
  await page.find('textarea').setValue('New')
  await page.find('textarea').trigger('keydown', { key: 'Enter', ctrlKey: true })
  expect(page.find('textarea').attributes('readonly')).toBeDefined()
  land()
  await flushPromises()
  expect(page.find('textarea').element.value).toBe('New')
  expect(page.find('[data-prks-role="research-text-message"]').text()).toBe('Changed elsewhere.')
  await page.find('form').trigger('submit')
  await done
  expect(answers).toEqual(['New', 'New'])
  expect(page.text()).toBe('Text')
  expect(owner.ui.conceptEditing).toBe(false)
})

it('opens once when Edit is pressed again while the text is on its way', async () => {
  let arrive = (): void => undefined
  const again = vi.fn(async () => undefined)
  const done = edit(async (ask) => {
    await new Promise<void>((resolve) => { arrive = resolve })
    await ask({ defaultValue: 'Old' })
  })
  await edit(again)
  arrive()
  await flushPromises()
  expect(again).not.toHaveBeenCalled()
  expect(page.find('textarea').element.value).toBe('Old')
  await page.find('textarea').trigger('keydown', { key: 'Escape' })
  await done
  void edit(async (ask) => { await ask({ defaultValue: 'Next' }) })
  await flushPromises()
  expect(page.find('textarea').element.value).toBe('Next')
})

it('saves with the keyboard only through the form, which a Reader cannot submit', async () => {
  const answers: (string | null)[] = []
  void edit(async (ask) => { answers.push(await ask({ defaultValue: 'Old' })) })
  await flushPromises()
  await page.find('textarea').setValue('New')
  const hold = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation() }
  document.addEventListener('submit', hold, true)
  await page.find('textarea').trigger('keydown', { key: 'Enter', ctrlKey: true })
  document.removeEventListener('submit', hold, true)
  await flushPromises()
  expect(answers).toEqual([])
  expect(page.find('textarea').element.value).toBe('New')
})

it('asks before it drops changed text, on Escape and when the page is left', async () => {
  const answers: (string | null)[] = []
  void edit(async (ask) => { answers.push(await ask({ defaultValue: 'Old' })) })
  await flushPromises()
  expect(await assessDetailEditLeave(owner)).toBeNull()
  await page.find('textarea').setValue('New')
  window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
  expect(await assessDetailEditLeave(owner)).not.toBeNull()
  await page.find('textarea').trigger('keydown', { key: 'Escape' })
  await flushPromises()
  expect(page.find('textarea').element.value).toBe('New')
  window.prksConfirmUnsavedRouteLeave = vi.fn(async () => true)
  await page.find('textarea').trigger('keydown', { key: 'Escape' })
  await flushPromises()
  expect(answers).toEqual([null])
  expect(page.text()).toBe('Text')
})

it('cancels with Escape from its buttons, after an open list of highlights took one', async () => {
  window.prksContextFromElement = (() => ({ tabId: 'main' })) as typeof window.prksContextFromElement
  const answers: (string | null)[] = []
  void edit(async (ask) => { answers.push(await ask({ defaultValue: 'Old' })) })
  await flushPromises()
  await page.find('[data-prks-role="insert-highlight"]').trigger('click')
  const save = page.find('[data-prks-role="research-text-save"]')
  await save.trigger('keydown', { key: 'Escape' })
  await flushPromises()
  expect(answers).toEqual([])
  await save.trigger('keydown', { key: 'Escape' })
  await flushPromises()
  expect(answers).toEqual([null])
  delete window.prksContextFromElement
})

it('ends with the page of its record, and a late question of that edit shows nothing', async () => {
  const answers: (string | null)[] = []
  let late = (): void => undefined
  const done = edit(async (ask) => {
    answers.push(await ask({ defaultValue: 'Old' }))
    await new Promise<void>((resolve) => { late = resolve })
    answers.push(await ask({ defaultValue: 'New' }))
  })
  await flushPromises()
  generation.value += 1
  await flushPromises()
  expect(page.text()).toBe('Text')
  late()
  await done
  expect(answers).toEqual([null, null])
})
