import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import type { WorkPanelPerson, WorkPanelTag } from './panel-read'
import WorkPeopleList from './WorkPeopleList.vue'
import WorkTagList from './WorkTagList.vue'

const role = vi.hoisted(() => ({ readOnly: null as unknown as { value: boolean } }))
vi.mock('../library-role/role', async () => {
  role.readOnly = (await import('vue')).ref(false)
  return { readOnly: role.readOnly }
})

enableAutoUnmount(afterEach)

const person = (personId: string, roleType: string, displayName = personId): WorkPanelPerson =>
  ({ personId, roleType, displayName, canonicalName: displayName, orderIndex: '0' })
const tag = (id: string, waiting = false): WorkPanelTag => ({ id, name: id, color: '#abc', waiting })
const active = () => document.activeElement as HTMLElement

beforeEach(() => {
  role.readOnly.value = false
  document.body.innerHTML = '<div id="panel-content"><button class="work-link-person-btn"></button>' +
    '<button data-prks-action="work-tag-picker"></button><div id="at"></div></div>'
})
afterEach(() => { vi.unstubAllGlobals() })

async function openMenu(trigger: HTMLElement): Promise<HTMLElement[]> {
  trigger.focus()
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await flushPromises()
  return [...document.querySelectorAll<HTMLElement>('.work-person-menu [role^="menuitem"]')]
}

describe('the people of a file', () => {
  it('keeps the same chips for an Editor and a Reader, who gets no menu', async () => {
    const list = mount(WorkPeopleList, { props: { workId: 'W1', people: [person('P1', 'Author'), person('P2', 'Editor'), person('P1', 'Editor')] } })
    expect(list.findAll('h4').map((title) => title.text())).toEqual(['Author', 'Editor'])
    expect(list.findAll('.work-linked-persons__menu').map((button) => button.attributes('aria-label')))
      .toEqual(['Actions for P1, Author', 'Actions for P2, Editor', 'Actions for P1, Editor'])
    role.readOnly.value = true
    await nextTick()
    expect(list.findAll('.work-linked-persons__chip')).toHaveLength(3)
    expect(list.findAll('.work-linked-persons__menu')).toHaveLength(0)
  })

  it('unlinks from the menu and moves the focus to the next person, then to Link person', async () => {
    const people = ref([person('P1', 'Author'), person('P2', 'Author')])
    const unlink = vi.fn(async (link: { personId: string }) => {
      people.value = people.value.filter((row) => row.personId !== link.personId)
    })
    vi.stubGlobal('prksRemoveWorkRoleLink', unlink)
    mount(defineComponent(() => () => h(WorkPeopleList, { workId: 'W1', people: people.value })), { attachTo: '#at' })
    for (const id of ['P1', 'P2']) {
      const items = await openMenu(document.querySelector<HTMLElement>(`[data-person-id="${id}"]`)!)
      items.find((item) => item.dataset.personAction === 'unlink')!.click()
      await flushPromises()
      expect(unlink).toHaveBeenLastCalledWith(expect.objectContaining({ workId: 'W1', personId: id, roleType: 'Author' }))
      if (id === 'P1') await vi.waitFor(() => expect(active().dataset.personId).toBe('P2'))
      else await vi.waitFor(() => expect(active().className).toBe('work-link-person-btn'))
    }
  })

  it('changes the role from the menu and offers no role that the person has already', async () => {
    const people = ref([person('P1', 'Author'), person('P1', 'Reviewer'), person('P2', 'Author')])
    const change = vi.fn(async (_link: unknown, next: string) => {
      people.value = [people.value[1]!, people.value[2]!, person('P1', next)]
    })
    vi.stubGlobal('prksChangeWorkPersonRole', change)
    mount(defineComponent(() => () => h(WorkPeopleList, { workId: 'W1', people: people.value })), { attachTo: '#at' })
    const items = await openMenu(document.querySelector<HTMLElement>('[data-person-id="P1"][data-role-type="Author"]')!)
    const item = (name: string) => items.find((row) => row.dataset.role === name)!
    expect(item('Author').getAttribute('aria-checked')).toBe('true')
    expect(item('Reviewer').hasAttribute('data-disabled')).toBe(true)
    item('Editor').click()
    await flushPromises()
    expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ personId: 'P1', roleType: 'Author' }), 'Editor')
    await vi.waitFor(() => expect(active().dataset.roleType).toBe('Editor'))
    expect(active().dataset.personId).toBe('P1')
  })

  it('moves the focus on from a removed role, not to another role of the same person', async () => {
    const people = ref([person('P1', 'Author'), person('P2', 'Author'), person('P1', 'Editor')])
    vi.stubGlobal('prksRemoveWorkRoleLink', vi.fn(async (link: WorkPanelPerson) => {
      people.value = people.value.filter((row) => row.personId !== link.personId || row.roleType !== link.roleType)
    }))
    mount(defineComponent(() => () => h(WorkPeopleList, { workId: 'W1', people: people.value })), { attachTo: '#at' })
    const unlink = async (id: string, name: string) => {
      const items = await openMenu(document.querySelector<HTMLElement>(`[data-person-id="${id}"][data-role-type="${name}"]`)!)
      items.find((item) => item.dataset.personAction === 'unlink')!.click()
      await flushPromises()
    }
    await unlink('P1', 'Author')
    await vi.waitFor(() => expect(active().dataset.personId).toBe('P2'))
    await unlink('P1', 'Editor')
    await vi.waitFor(() => expect(active().className).toBe('work-link-person-btn'))
  })
})

describe('the tags of a file', () => {
  it('have a Remove each, which waits with its change, and none for a Reader', async () => {
    const tags = ref([tag('Marsh'), tag('Fen', true)])
    mount(defineComponent(() => () => h(WorkTagList, { tags: tags.value })), { attachTo: '#at' })
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('.work-tag-remove')]
    expect(buttons().map((button) => [button.getAttribute('aria-label'), button.disabled]))
      .toEqual([['Remove tag Marsh', false], ['Remove tag Fen', true]])
    const remove = vi.fn(async () => {})
    vi.stubGlobal('prksRemoveWorkTag', remove)
    buttons()[0]!.focus()
    buttons()[0]!.click()
    expect(remove).toHaveBeenCalledExactlyOnceWith(tag('Marsh').id)
    tags.value = [tag('Fen')]
    await nextTick()
    expect(active()).toBe(buttons()[0])
    buttons()[0]!.click()
    tags.value = []
    await nextTick()
    expect(active().dataset.prksAction).toBe('work-tag-picker')
    tags.value = [tag('Fen')]
    role.readOnly.value = true
    await nextTick()
    expect(document.querySelectorAll('.work-tag-chip')).toHaveLength(1)
    expect(buttons()).toHaveLength(0)
  })
})
