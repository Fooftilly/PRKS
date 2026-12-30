import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { h, render } from 'vue'
import { readOnly } from '../library-role/role'
import WorkPdfAnnotationPopup from './WorkPdfAnnotationPopup.vue'

const state = {
  open: true,
  annId: 'A',
  epoch: 1,
  comment: '',
  meta: 'Page 1',
  pageIndex: 0,
  generation: 1,
  deletable: true,
  quotable: true,
}

describe('annotation popup anchor', () => {
  const panes: HTMLElement[] = []

  afterEach(() => {
    for (const pane of panes.splice(0)) pane.remove()
  })

  it('positions the popup when an offscreen list open mounts the anchor later', async () => {
    const pane = document.createElement('div')
    document.body.appendChild(pane)
    panes.push(pane)
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state,
        tabId: 'tab-a',
        anchor: () => pane.querySelector<HTMLElement>('[data-prks-role="pdf-annotation-anchor"]'),
        boundary: () => pane,
        onSave: () => {},
        onClose: () => {},
        onDelete: () => {},
      },
    })
    await flushPromises()
    const popup = wrapper.get('[data-prks-role="pdf-annotation-popup"]').element as HTMLElement
    expect(popup.style.left).toBe('')

    const anchor = document.createElement('div')
    anchor.setAttribute('data-prks-role', 'pdf-annotation-anchor')
    anchor.setAttribute('data-prks-annotation-id', 'A')
    pane.appendChild(anchor)
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(popup.style.left).not.toBe('')
    expect(popup.style.top).not.toBe('')
    wrapper.unmount()
  })

  it('moves when the annotation list takes a part of the reader', async () => {
    const rect = (left: number, width: number) => () => new DOMRect(left, 0, width, 40)
    const pane = document.createElement('div')
    const host = document.createElement('div')
    const anchor = document.createElement('div')
    pane.append(anchor, host)
    document.body.appendChild(pane)
    panes.push(pane)
    const root = document.documentElement
    Object.defineProperties(root, { clientWidth: { value: 1000, configurable: true }, clientHeight: { value: 800, configurable: true } })
    let free = 1000
    host.getBoundingClientRect = () => new DOMRect(0, 0, free, 800)
    Object.defineProperty(host, 'clientWidth', { get: () => free })
    Object.defineProperty(host, 'clientHeight', { value: 800 })
    anchor.getBoundingClientRect = rect(800, 100)
    render(h(WorkPdfAnnotationPopup, {
      state, tabId: 'tab-a', anchor: () => anchor, boundary: () => pane,
      onSave: () => {}, onClose: () => {}, onDelete: () => {},
    }), host)
    const popup = host.firstElementChild as HTMLElement
    Object.defineProperty(popup, 'offsetWidth', { value: 320 })
    popup.getBoundingClientRect = rect(0, 320)
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
    await flushPromises()
    await settle()
    const alone = parseFloat(popup.style.left)
    free = 650
    pane.appendChild(document.createElement('aside'))
    await flushPromises()
    await settle()
    expect([alone, parseFloat(popup.style.left)]).toEqual([1000 - 320 - 8, 650 - 320 - 8])
    render(null, host)
    Reflect.deleteProperty(root, 'clientWidth')
    Reflect.deleteProperty(root, 'clientHeight')
  })

  it('binds when the same anchor node changes annotation id in place', async () => {
    const pane = document.createElement('div')
    document.body.appendChild(pane)
    panes.push(pane)
    const anchor = document.createElement('div')
    anchor.setAttribute('data-prks-role', 'pdf-annotation-anchor')
    anchor.setAttribute('data-prks-annotation-id', 'other')
    pane.appendChild(anchor)
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state,
        tabId: 'tab-a',
        anchor: () => pane.querySelector<HTMLElement>('[data-prks-annotation-id="A"]'),
        boundary: () => pane,
        onSave: () => {},
        onClose: () => {},
        onDelete: () => {},
      },
    })
    await flushPromises()
    const popup = wrapper.get('[data-prks-role="pdf-annotation-popup"]').element as HTMLElement
    expect(popup.style.left).toBe('')

    anchor.setAttribute('data-prks-annotation-id', 'A')
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pane.querySelectorAll('[data-prks-role="pdf-annotation-anchor"]')).toHaveLength(1)
    expect(popup.style.left).not.toBe('')
    expect(popup.style.top).not.toBe('')
    wrapper.unmount()
  })
})

describe('annotation popup escape', () => {
  const mounted: Array<{ unmount: () => void }> = []

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
  })

  it('saves the active draft once per shortcut and leaves plain Enter and composition alone', async () => {
    const saves: unknown[] = []
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: (text, ticket) => saves.push([text, ticket]),
        onClose: () => {}, onDelete: () => {},
      },
    })
    mounted.push(wrapper)
    const field = wrapper.get('textarea')
    expect(wrapper.get('label').attributes('for')).toBe(field.attributes('id'))
    expect(field.attributes('id')).toBe('prks-pdf-comment-tab-a')
    const header = wrapper.findAll('.pdf-annotation-popup__header button')
    expect(header.map(button => button.text())).toEqual(['Delete annotation', 'Cancel'])
    expect(header[0]!.classes()).not.toContain('prks-btn--compact')
    expect(wrapper.get('.pdf-annotation-popup__actions').text()).toBe('Save comment')
    await field.setValue('New comment')
    for (const options of [{}, { ctrlKey: true, isComposing: true }, { metaKey: true, repeat: true }, { ctrlKey: true, shiftKey: true }]) {
      await field.trigger('keydown', { key: 'Enter', ...options })
    }
    expect(saves).toEqual([])
    await field.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await field.trigger('keydown', { key: 'Enter', metaKey: true })
    const save = ['New comment', { generation: 1, annId: 'A', epoch: 1 }]
    expect(saves).toEqual([save, save])
  })

  it('keeps the text of a former Editor without an action that changes the annotation', async () => {
    const saved: string[] = []
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: (text: string) => { saved.push(text) }, onClose: () => {}, onDelete: () => {}, onPassage: () => {},
      },
    })
    const text = wrapper.get<HTMLTextAreaElement>('textarea')
    await text.setValue('Typed before')
    expect(wrapper.findAll('button')).toHaveLength(4)
    readOnly.value = true
    await flushPromises()
    expect(wrapper.findAll('button').map((button) => button.attributes('aria-label') ?? button.text())).toEqual(['Cancel'])
    expect(text.element.value).toBe('Typed before')
    expect(text.element.readOnly).toBe(true)
    await text.trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(saved).toEqual([])
    readOnly.value = false
    wrapper.unmount()
  })

  it('closes only the popup whose textarea received Escape', async () => {
    const closed: string[] = []
    const openState = {
      open: true,
      epoch: 1,
      comment: '',
      meta: 'Page 1',
      pageIndex: 0,
      generation: 1,
      deletable: true,
      quotable: true,
    }
    const wrapperA = mount(WorkPdfAnnotationPopup, {
      props: {
        state: { ...openState, annId: 'A' },
        tabId: 'tab-a',
        anchor: () => null,
        boundary: () => null,
        onSave: () => {},
        onClose: () => {
          closed.push('A')
        },
        onDelete: () => {},
      },
      attachTo: document.body,
    })
    const wrapperB = mount(WorkPdfAnnotationPopup, {
      props: {
        state: { ...openState, annId: 'B', comment: 'kept' },
        tabId: 'tab-b',
        anchor: () => null,
        boundary: () => null,
        onSave: () => {},
        onClose: () => {
          closed.push('B')
        },
        onDelete: () => {},
      },
      attachTo: document.body,
    })
    mounted.push(wrapperA, wrapperB)
    await flushPromises()

    const textA = wrapperA.get('[data-prks-role="pdf-annotation-popup-text"]')
    const textB = wrapperB.get('[data-prks-role="pdf-annotation-popup-text"]')
    await textA.setValue('only-a')
    await textB.setValue('kept')
    textA.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))

    expect(closed).toEqual(['A'])
    expect((textB.element as HTMLTextAreaElement).value).toBe('kept')
    expect(wrapperB.find('[data-prks-role="pdf-annotation-popup"]').exists()).toBe(true)
  })
})

describe('annotation popup Passage action', () => {
  it('asks the host to save the marked text as a Passage, with the ticket of this popup', async () => {
    const asked: unknown[] = []
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
        onPassage: (ticket: unknown) => asked.push(ticket),
      },
    })
    await flushPromises()
    await wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').trigger('click')
    expect(asked).toEqual([{ generation: 1, annId: 'A', epoch: 1 }])
    await flushPromises()
    expect(wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').text()).toBe('Save as Passage')
    wrapper.unmount()
  })

  it('stays busy and takes no second activation until the host answers', async () => {
    const asked: unknown[] = []
    let answer: (saved: boolean) => void = () => {}
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
        onPassage: (ticket: unknown) => {
          asked.push(ticket)
          return new Promise<boolean>((resolve) => { answer = resolve })
        },
      },
    })
    await flushPromises()
    const button = () => wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]')
    await button().trigger('click')
    await button().trigger('click')
    expect(asked).toHaveLength(1)
    expect(button().attributes('aria-busy')).toBe('true')
    expect(button().text()).toBe('Saving as Passage…')
    answer(true)
    await flushPromises()
    expect(button().attributes('aria-busy')).toBeUndefined()
    expect(button().text()).toBe('Save as Passage')
    await button().trigger('click')
    expect(asked).toHaveLength(2)
    wrapper.unmount()
  })

  it('says that the Passage is saved and offers what comes next, until the popup shows another annotation', async () => {
    const inserted = vi.fn(() => ({ message: 'Passage added to your notes', actions: [] }))
    const wrapper = mount(WorkPdfAnnotationPopup, {
      attachTo: document.body,
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
        onPassage: async () => ({ message: 'Passage saved', actions: [{ label: 'Insert in notes', run: inserted }] }),
      },
    })
    await flushPromises()
    const save = () => wrapper.find<HTMLElement>('[data-prks-role="pdf-annotation-popup-passage"]')
    const said = wrapper.get('[role="status"]')
    expect(said.text()).toBe('')
    save().element.focus()
    await save().trigger('click')
    await flushPromises()
    expect(said.text()).toBe('Passage saved')
    expect(save().exists()).toBe(false)
    expect(document.activeElement?.textContent).toContain('Insert in notes')
    await wrapper.get('.pdf-annotation-popup__actions button').trigger('click')
    await flushPromises()
    expect(inserted).toHaveBeenCalledOnce()
    expect(said.text()).toBe('Passage added to your notes')
    await wrapper.setProps({ state: { ...state, annId: 'B', epoch: 2 } })
    expect(said.text()).toBe('')
    expect(save().exists()).toBe(true)
    wrapper.unmount()
  })

  it('stays busy for the same annotation when its popup opens again', async () => {
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
        onPassage: () => new Promise<boolean>(() => {}),
      },
    })
    await flushPromises()
    await wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').trigger('click')
    await wrapper.setProps({ state: { ...state, open: false, epoch: 2 } })
    await wrapper.setProps({ state: { ...state, epoch: 3 } })
    expect(wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').attributes('aria-busy')).toBe('true')
    wrapper.unmount()
  })

  it('keeps each annotation busy until its own save answers', async () => {
    const answers = new Map<string, (saved: boolean) => void>()
    const calls: string[] = []
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
        onPassage: (ticket: { annId: string }) => {
          calls.push(ticket.annId)
          return new Promise<boolean>((resolve) => { answers.set(ticket.annId, resolve) })
        },
      },
    })
    await flushPromises()
    const busy = () => wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').attributes('aria-busy')
    const show = (annId: string, epoch: number) => wrapper.setProps({ state: { ...state, annId, epoch } })
    const click = () => wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').trigger('click')
    await click()
    await show('B', 2)
    await click()
    await show('A', 3)
    expect(busy()).toBe('true')
    await click()
    expect(calls).toEqual(['A', 'B'])
    answers.get('B')?.(true)
    await flushPromises()
    expect(busy()).toBe('true')
    await show('B', 4)
    expect(busy()).toBeUndefined()
    answers.get('A')?.(true)
    await flushPromises()
    await show('A', 5)
    expect(busy()).toBeUndefined()
    wrapper.unmount()
  })

  it('has no Passage action for an annotation that marks no text', async () => {
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state: { ...state, quotable: false }, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {}, onPassage: () => true,
      },
    })
    await flushPromises()
    expect(wrapper.find('[data-prks-role="pdf-annotation-popup-passage"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('is not busy for another annotation while one is saved', async () => {
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
        onPassage: () => new Promise<boolean>(() => {}),
      },
    })
    await flushPromises()
    await wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').trigger('click')
    await wrapper.setProps({ state: { ...state, annId: 'B', epoch: 2 } })
    expect(wrapper.get('[data-prks-role="pdf-annotation-popup-passage"]').attributes('aria-busy')).toBeUndefined()
    wrapper.unmount()
  })

  it('has no Passage action when the host cannot save Passages', async () => {
    const wrapper = mount(WorkPdfAnnotationPopup, {
      props: {
        state, tabId: 'tab-a', anchor: () => null, boundary: () => null,
        onSave: () => {}, onClose: () => {}, onDelete: () => {},
      },
    })
    await flushPromises()
    expect(wrapper.find('[data-prks-role="pdf-annotation-popup-passage"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('the meaning of a highlight', () => {
  const open = (highlight: { color: string, meaning: string } | null, chosen: unknown[] = []) => mount(WorkPdfAnnotationPopup, {
    props: {
      state: { ...state, highlight }, tabId: 'tab-a', anchor: () => null, boundary: () => null,
      onSave: () => {}, onClose: () => {}, onDelete: () => {},
      onMeaning: (meaning, ticket) => { chosen.push([meaning?.id ?? null, ticket]) },
    },
  })

  afterEach(() => {
    readOnly.value = false
  })

  it('stands on the meaning it has and gives the choice to the reader', async () => {
    const chosen: unknown[] = []
    const popup = open({ color: '#86efac', meaning: 'evidence' }, chosen)
    expect(popup.get('fieldset').text()).toBe('MeaningClaimEvidenceDefinitionQuestionNo meaning')
    expect(popup.get<HTMLInputElement>('input:checked').element.value).toBe('evidence')
    await popup.get('input[value=claim]').setValue()
    await popup.get('input[value=""]').setValue()
    const ticket = { generation: 1, annId: 'A', epoch: 1 }
    expect(chosen).toEqual([['claim', ticket], [null, ticket]])
    popup.unmount()
  })

  it('goes back to the meaning it still has when the change was refused', async () => {
    const popup = open({ color: '#86efac', meaning: 'evidence' })
    await popup.get('input[value=claim]').setValue()
    await popup.setProps({ state: { ...state, highlight: { color: '#86efac', meaning: 'evidence' } } })
    expect(popup.get<HTMLInputElement>('input:checked').element.value).toBe('evidence')
    popup.unmount()
  })

  it('is none for a highlight whose meaning the Library removed', () => {
    const popup = open({ color: '#86efac', meaning: 'gone' })
    expect(popup.get<HTMLInputElement>('input:checked').element.value).toBe('')
    popup.unmount()
  })

  it('is not there for an annotation that is no highlight', () => {
    const popup = open(null)
    expect(popup.find('fieldset').exists()).toBe(false)
    popup.unmount()
  })

  it('is only shown to a Reader', () => {
    readOnly.value = true
    const popup = open({ color: '#86efac', meaning: 'evidence' })
    expect(popup.find('input').exists()).toBe(false)
    expect(popup.get('p.pdf-annotation-popup__meaning').text()).toBe('Evidence')
    popup.unmount()
  })
})
