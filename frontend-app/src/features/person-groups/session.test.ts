import '../../../../frontend/js/research-links.js'
import { assessDetailEditLeave } from '../detail-edit-leave'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { nextTick } from 'vue'
import { dismissRouteSurface } from '../../route-surface/lifecycle'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PERSON_GROUPS_RETAIN_SURFACE_KEY,
  presentPersonGroupDetail,
  presentPersonGroupsIndex,
  resetPersonGroupsSessionForTests,
} from './session'

afterEach(() => {
  resetPersonGroupsSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

async function flushView(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function owner(tabId: string) {
  const cleanups: Array<() => void> = []
  return {
    tabId,
    generation: 1,
    isCurrent: () => true,
    lastResolvedRoute: { name: 'people-groups' as const, params: {} },
    ui: {
      personGroupEditing: false,
      personGroupMembersEditing: false,
      personGroupEditSession: 0,
      personGroupMemberSession: 0,
      personGroupFieldBaseline: null as null | {
        name: string
        description: string
        parent_id: string
        parent_name: string
        groupId?: string
      },
      personGroupIndex: { query: '', expandedIds: [] as string[] },
    },
    getEntity: () => null as { id?: string; name?: string } | null,
    registerCleanup(fn: () => void) {
      cleanups.push(fn)
    },
    runCleanups() {
      const pending = cleanups.splice(0)
      pending.forEach((fn) => fn())
    },
    [PERSON_GROUPS_RETAIN_SURFACE_KEY]: false,
  }
}

const parent = { id: 'G1', name: 'Parent Branch', parent_id: '', member_count: 0, child_count: 1 }
const child = { id: 'G2', name: 'Child Branch', parent_id: 'G1', member_count: 0, child_count: 0 }

function typeSearch(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Person Groups session', () => {
  it('keeps each member picker label, list and active option in its own pane', async () => {
    const nodeModule = 'node:module'
    const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
      createRequire: (url: string) => (id: string) => unknown
    }
    createRequire(import.meta.url)('../../../../frontend/js/combobox-keys.js')

    const panes = [host(), host()]
    const names = ['Ada Alpha', 'Bea Beta']
    for (const [index, pane] of panes.entries()) {
      const id = 'G' + index
      const group = { id, name: id, parent: null, description: '', children: [], members: [] }
      presentPersonGroupDetail({ owner: owner('tab-' + index), host: pane, group, membersEditing: true, generation: 1 })
    }
    await flushView()
    for (const [index, pane] of panes.entries()) {
      const list = pane.querySelector<HTMLElement>('[role="listbox"]')!
      const row = document.createElement('div')
      row.className = 'result-item'
      row.textContent = names[index]
      list.append(row)
      list.classList.remove('hidden')
      list.classList.add('is-open')
    }
    await flushView()
    for (const [index, pane] of panes.entries()) {
      const input = pane.querySelector<HTMLInputElement>('[role="combobox"]')!
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      const active = document.getElementById(input.getAttribute('aria-activedescendant')!)
      expect(active?.textContent).toBe(names[index])
      expect(document.getElementById(input.getAttribute('aria-controls')!)).toBe(pane.querySelector('[role="listbox"]'))
      expect(pane.querySelector('label')?.control).toBe(input)
    }
  })

  it('keeps member lookup local, including when managing a filtered list', async () => {
    const members = ['Ada', 'Jules', 'Sam', 'Sarah', 'Luis', 'Kim'].map((first_name, index) => ({
      id: 'P' + index, first_name, last_name: first_name === 'Luis' ? 'Straße' : 'Bell',
    }))
    const pane = owner('members')
    const el = host()
    const group = { id: 'G3', name: 'Branch', parent: null, description: '', children: [], members }
    const render = (membersEditing: boolean, data = group) => presentPersonGroupDetail({
      owner: pane, host: el, group: data, generation: 1, membersEditing,
    })
    render(false)
    const input = el.querySelector<HTMLInputElement>('.group-members-filter input')!
    const search = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flushView()
    }
    await search('missing')
    expect(el.textContent).toContain('No people match')
    await search('LUIS STRASSE')
    expect(el.querySelector('.group-detail__members .prks-scope-line')?.textContent).toMatch(/1\D+6/)
    await search(' KIM b ')
    expect(el.querySelector('.group-detail__count')?.textContent).toBe('6')
    expect(el.querySelector('.group-detail__members .prks-scope-line')?.textContent).toMatch(/1\D+6/)
    expect(el.querySelector('.prks-people-list__link')?.getAttribute('href')).toBe('#/people/P5')
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const [list, timeline] = el.querySelectorAll<HTMLButtonElement>('[data-prks-role="timeline-switch"] button')
    for (const view of [list!, timeline!]) {
      view.click()
      await flushView()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    }
    expect(el.querySelector('.prks-people-list__link')).toBeNull()
    expect(navigate.mock.calls).toEqual(Array(2).fill(['#/people/P5', { tabId: 'members' }]))
    render(true)
    await flushView()
    expect(el.querySelector('.group-members-filter')).toBeNull()
    expect(el.querySelectorAll('[data-remove-member]')).toHaveLength(1)
    expect(el.querySelector('[data-remove-member="P5"]')).not.toBeNull()
    el.querySelector<HTMLButtonElement>('.group-members-clear')!.click()
    await flushView()
    expect(el.querySelectorAll('[data-remove-member]')).toHaveLength(6)
    expect(document.activeElement).toBe(el.querySelector('[data-group-add-member-search]'))
    render(false, { ...group, members: members.slice(0, 2) })
    await flushView()
    expect(el.querySelector('.group-members-filter')).toBeNull()
  })

  it('keeps the member search and its focus when a refresh leaves too few members to show it', async () => {
    const members = ['Ada', 'Jules', 'Sam', 'Sarah', 'Luis', 'Kim'].map((first_name, index) => ({
      id: 'P' + index, first_name, last_name: 'Bell',
    }))
    const pane = owner('members-refresh')
    const el = host()
    const group = { id: 'G4', name: 'Branch', parent: null, description: '', children: [], members }
    presentPersonGroupDetail({ owner: pane, host: el, group, generation: 1 })
    await flushView()
    const input = el.querySelector<HTMLInputElement>('.group-members-filter input')!
    input.focus()
    input.value = 'kim'
    input.dispatchEvent(new Event('input'))
    await flushView()
    presentPersonGroupDetail({ owner: pane, host: el, group: { ...group, members: members.slice(0, 5) }, generation: 2 })
    await flushView()
    el.querySelector<HTMLButtonElement>('.group-members-filter button')!.click()
    await flushView()
    expect(el.querySelector('.group-members-filter input')).toBe(input)
    expect(document.activeElement).toBe(input)
    const result = el.querySelector<HTMLElement>('[data-person-id] a, [data-person-id] button')!
    result.focus()
    await flushView()
    expect(el.querySelector('.group-members-filter input')).toBe(input)
    result.blur()
    await flushView()
    expect(el.querySelector('.group-members-filter')).toBeNull()
  })

  it('keeps hierarchy links and the member shortcut in the owning pane', async () => {
    const main = host()
    const side = host()
    const group = {
      id: 'G3', name: 'Branch', parent, description: '', children: [child], members: [],
    }
    presentPersonGroupDetail({ owner: owner('main'), host: main, group, generation: 1 })
    presentPersonGroupDetail({ owner: owner('side'), host: side, group, generation: 1 })
    await flushView()
    expect(side.querySelectorAll('a[href="#/people/groups/G1"]')).toHaveLength(1)
    expect(side.querySelector('a[href="#/people/groups/G2"]')?.textContent).toContain('Child Branch')
    side.querySelector<HTMLButtonElement>('.group-detail__jump')!.click()
    expect(document.activeElement).toBe(side.querySelector('[data-prks-group-members-toggle]'))
    expect(side.querySelector('[data-group-add-member-search]')).toBeNull()
  })

  it('counts and opens only direct matches and keeps collapsed branches out of the tab order', async () => {
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    const el = host()
    presentPersonGroupsIndex({ owner: owner('g'), host: el, items: [parent, child], generation: 1 })
    await flushView()
    const search = el.querySelector<HTMLInputElement>('#prks-group-library-search')!
    const branch = el.querySelector('.prks-group-tree__branch')!
    expect(branch.hasAttribute('inert')).toBe(true)
    const row = (id: string) => el.querySelector(`.prks-group-tree__row[data-group-id="${id}"]`)!
    expect(row('G1').querySelector('.prks-group-tree__toggle')).not.toBeNull()
    expect(row('G2').querySelector('[aria-expanded]')).toBeNull()
    expect(row('G2').querySelector('.prks-group-tree__toggle')).toBeNull()
    const expandAll = el.querySelector<HTMLButtonElement>('#prks-group-library-expand-toggle')!
    expect([expandAll.hidden, expandAll.disabled]).toEqual([false, false])
    typeSearch(search, 'branch')
    await nextTick()
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(navigate).not.toHaveBeenCalled()
    typeSearch(search, 'child')
    await nextTick()
    expect(el.querySelectorAll('.prks-group-tree__row')).toHaveLength(2)
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('1 of 2 matching')
    expect(branch.hasAttribute('inert')).toBe(false)
    expect(el.querySelector('.prks-group-tree__toggle')).toBeNull()
    expect([expandAll.hidden, expandAll.disabled]).toEqual([true, true])
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(navigate).toHaveBeenCalledWith('#/people/groups/G2', { tabId: 'g' })
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(search.value).toBe('')
    expect(branch.hasAttribute('inert')).toBe(true)
  })

  it('restores each pane search and collapse after index, detail, and index', async () => {
    const main = owner('main')
    const secondary = owner('secondary')
    const mainHost = host()
    const secondaryHost = host()
    const detail = {
      id: 'G1',
      name: 'Parent Branch',
      description: '',
      parent: null,
      children: [],
      members: [],
    }
    presentPersonGroupsIndex({ owner: main, host: mainHost, items: [parent, child], generation: 1 })
    presentPersonGroupsIndex({ owner: secondary, host: secondaryHost, items: [parent, child], generation: 1 })
    await flushView()
    const mainToggle = mainHost.querySelector('.prks-group-tree__toggle')
    expect(mainToggle).toBeInstanceOf(HTMLButtonElement)
    mainToggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const mainSearch = mainHost.querySelector('#prks-group-library-search')
    const secondarySearch = secondaryHost.querySelector('#prks-group-library-search')
    expect(mainSearch).toBeInstanceOf(HTMLInputElement)
    expect(secondarySearch).toBeInstanceOf(HTMLInputElement)
    typeSearch(mainSearch as HTMLInputElement, 'Parent')
    typeSearch(secondarySearch as HTMLInputElement, 'side-only')
    await flushView()
    expect(main.ui.personGroupIndex).toEqual({ query: 'Parent', expandedIds: ['G1'] })
    expect(secondary.ui.personGroupIndex).toEqual({ query: 'side-only', expandedIds: [] })
    expect(secondaryHost.textContent).toContain('No groups match your search.')

    presentPersonGroupDetail({ owner: main, host: mainHost, group: detail, generation: 2 })
    presentPersonGroupDetail({ owner: secondary, host: secondaryHost, group: detail, generation: 2 })
    await flushView()
    expect(mainHost.querySelector('[data-prks-person-groups-index-view]')).toBeNull()
    expect(secondaryHost.querySelector('[data-prks-person-groups-index-view]')).toBeNull()

    presentPersonGroupsIndex({ owner: main, host: mainHost, items: [parent, child], generation: 3 })
    presentPersonGroupsIndex({ owner: secondary, host: secondaryHost, items: [parent, child], generation: 3 })
    await flushView()
    const mainRestored = mainHost.querySelector('#prks-group-library-search')
    const secondaryRestored = secondaryHost.querySelector('#prks-group-library-search')
    expect(mainRestored).toBeInstanceOf(HTMLInputElement)
    expect(secondaryRestored).toBeInstanceOf(HTMLInputElement)
    expect((mainRestored as HTMLInputElement).value).toBe('Parent')
    expect((secondaryRestored as HTMLInputElement).value).toBe('side-only')
    expect(main.ui.personGroupIndex.expandedIds).toEqual(['G1'])
    expect(secondary.ui.personGroupIndex.expandedIds).toEqual([])
    expect(secondaryHost.textContent).not.toContain('Parent Branch')

    mainHost.querySelector('#prks-group-library-search-clear')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushView()
    const mainRow = mainHost.querySelector('[role="treeitem"][data-tree-row="G1"]')
    const mainBranch = mainHost.querySelector('.prks-group-tree__branch[data-group-id="G1"]')
    expect(mainRow?.getAttribute('aria-expanded')).toBe('true')
    expect(mainBranch?.classList.contains('is-collapsed')).toBe(false)
    expect(mainHost.textContent).toContain('Child Branch')
    expect((secondaryHost.querySelector('#prks-group-library-search') as HTMLInputElement).value).toBe('side-only')
    expect(secondary.ui.personGroupIndex).toEqual({ query: 'side-only', expandedIds: [] })

    const fresh = owner('fresh')
    const freshHost = host()
    presentPersonGroupsIndex({ owner: fresh, host: freshHost, items: [parent, child], generation: 1 })
    await flushView()
    const freshSearch = freshHost.querySelector('#prks-group-library-search')
    const freshRow = freshHost.querySelector('[role="treeitem"][data-tree-row="G1"]')
    expect(freshSearch).toBeInstanceOf(HTMLInputElement)
    expect((freshSearch as HTMLInputElement).value).toBe('')
    expect(freshRow?.getAttribute('aria-expanded')).toBe('false')
    expect(main.ui.personGroupIndex.expandedIds).toEqual(['G1'])
  })

  it('retains the mounted surface across beginRoute and dismisses when the flag is clear', async () => {
    const pane = owner('main')
    const paneHost = host()
    presentPersonGroupsIndex({ owner: pane, host: paneHost, items: [parent], generation: 2 })
    await flushView()
    expect(paneHost.querySelector('[data-prks-person-groups-index-view]')).toBeTruthy()
    pane[PERSON_GROUPS_RETAIN_SURFACE_KEY] = true
    pane.runCleanups()
    expect(paneHost.querySelector('[data-prks-person-groups-index-view]')).toBeTruthy()
    pane[PERSON_GROUPS_RETAIN_SURFACE_KEY] = false
    pane.runCleanups()
    expect(paneHost.querySelector('[data-prks-person-groups-index-view]')).toBeNull()
  })

  it('shows the editor for the owning pane and keeps Cancel addressable', async () => {
    const pane = owner('main')
    pane.ui.personGroupEditing = true
    pane.ui.personGroupEditSession = 3
    pane.ui.personGroupFieldBaseline = {
      groupId: 'G1',
      name: 'Parent Branch',
      description: 'Group description',
      parent_id: '',
      parent_name: '',
    }
    pane.getEntity = () => ({ id: 'G1', name: 'Parent Branch' })
    const paneHost = host()
    presentPersonGroupDetail({
      owner: pane,
      host: paneHost,
      group: {
        id: 'G1',
        name: 'Parent Branch',
        description: 'Group description',
        parent: null,
        children: [],
        members: [],
      },
      editing: true,
      generation: 4,
    })
    await flushView()
    const name = paneHost.querySelector('#gd-name')
    expect(name).toBeInstanceOf(HTMLInputElement)
    expect((name as HTMLInputElement).value).toBe('Parent Branch')
    const save = paneHost.querySelector('#gd-save-btn')
    expect(save).toBeInstanceOf(HTMLButtonElement)
    expect((save as HTMLButtonElement).onclick).toEqual(expect.any(Function))
    expect(paneHost.querySelector('[data-prks-group-edit-cancel]')?.getAttribute('onclick')).toBeNull()
    expect(paneHost.querySelector('[data-group-add-member-search]')).toBeNull()
    const remove = paneHost.querySelector('#gd-delete-btn')
    expect(remove).toBeInstanceOf(HTMLButtonElement)
    expect(remove?.textContent).toContain('Delete group')
    dismissRouteSurface(pane)
    expect(paneHost.querySelector('.group-sidebar-pane--edit')).toBeNull()
  })

  it('guards typed group changes and picked parents only while they differ from the opening', async () => {
    const pane = owner('group')
    pane.ui.personGroupEditing = true
    pane.ui.personGroupEditSession = 1
    const el = host()
    const group = { id: 'G1', name: 'Branch', description: 'Original', parent: null, children: [], members: [] }
    pane.getEntity = () => group
    const confirm = vi.fn(() => false)
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', confirm)
    const paint = (generation: number) => presentPersonGroupDetail({
      owner: pane, host: el, group, editing: true, generation,
    })
    paint(1)
    await flushView()
    expect(await assessDetailEditLeave(pane)).toBeNull()
    const description = el.querySelector<HTMLTextAreaElement>('#gd-description')!
    description.value = 'New description'
    description.dispatchEvent(new Event('input', { bubbles: true }))
    expect(pageLeaveGuard().held()).toContain('detail-edit:group')
    expect(await assessDetailEditLeave(pane)).toMatchObject({ status: 'rejected-unsaved-edit' })
    description.value = 'Original'
    description.dispatchEvent(new Event('input', { bubbles: true }))
    expect(pageLeaveGuard().held()).not.toContain('detail-edit:group')
    const parent = el.querySelector<HTMLInputElement>('[data-gd-parent-search]')!
    el.querySelector<HTMLInputElement>('[data-gd-parent-id]')!.value = 'G2'
    parent.value = 'Parent'
    parent.dispatchEvent(new Event('change', { bubbles: true }))
    expect(pageLeaveGuard().held()).toContain('detail-edit:group')
    pageLeaveGuard().releaseTab('group')
    paint(2)
    await flushView()
    expect(pageLeaveGuard().held()).toContain('detail-edit:group')
    expect(parent.value).toBe('Parent')
    el.querySelector<HTMLButtonElement>('.group-sidebar__clear')!.click()
    expect(await assessDetailEditLeave(pane)).toBeNull()
    expect(pageLeaveGuard().held()).not.toContain('detail-edit:group')
    parent.value = 'Unsaved parent'
    parent.dispatchEvent(new Event('input', { bubbles: true }))
    expect(pageLeaveGuard().held()).toContain('detail-edit:group')
    dismissRouteSurface(pane)
    expect(pageLeaveGuard().held()).not.toContain('detail-edit:group')
    expect(await assessDetailEditLeave(pane)).toBeNull()
  })

  it('asks before Manage members ends a changed group edit', async () => {
    const toggled: Array<string | undefined> = []
    vi.stubGlobal('prksTogglePersonGroupMembersEdit', (target?: { tabId?: string }) => {
      toggled.push(target?.tabId)
    })
    const answers = [false, true]
    const confirm = vi.fn(async () => answers.shift())
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', confirm)
    const pane = owner('group')
    pane.ui.personGroupEditing = true
    pane.ui.personGroupEditSession = 1
    const group = { id: 'G1', name: 'Branch', description: 'Original', parent: null, children: [], members: [] }
    pane.getEntity = () => group
    const el = host()
    presentPersonGroupDetail({ owner: pane, host: el, group, editing: true, generation: 1 })
    await flushView()
    const description = el.querySelector<HTMLTextAreaElement>('#gd-description')!
    description.value = 'New description'
    description.dispatchEvent(new Event('input', { bubbles: true }))
    const members = el.querySelector<HTMLButtonElement>('[data-prks-group-members-toggle]')!
    members.click()
    await flushView()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(toggled).toEqual([])
    expect(el.querySelector<HTMLTextAreaElement>('#gd-description')?.value).toBe('New description')
    members.click()
    await flushView()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(toggled).toEqual(['group'])
  })

  it('reopens an edit from the new baseline instead of a canceled draft', async () => {
    const pane = owner('main')
    pane.ui.personGroupEditing = true
    pane.ui.personGroupEditSession = 1
    pane.ui.personGroupFieldBaseline = {
      groupId: 'G1',
      name: 'Parent Branch',
      description: 'Group description',
      parent_id: '',
      parent_name: '',
    }
    pane.getEntity = () => ({ id: 'G1', name: 'Parent Branch' })
    const paneHost = host()
    const detail = {
      id: 'G1',
      name: 'Parent Branch',
      description: 'Group description',
      parent: null,
      children: [],
      members: [],
    }
    presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editing: true, generation: 4 })
    await flushView()
    const name = paneHost.querySelector('#gd-name')
    expect(name).toBeInstanceOf(HTMLInputElement)
    const field = name as HTMLInputElement
    field.value = 'Canceled draft'
    field.dataset.prksGroupDraft = '1'
    pane.ui.personGroupEditSession = 2
    pane.ui.personGroupFieldBaseline = {
      groupId: 'G1',
      name: 'Fresh baseline',
      description: 'Kept description',
      parent_id: '',
      parent_name: '',
    }
    presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editing: true, generation: 4 })
    await flushView()
    const reopened = paneHost.querySelector('#gd-name')
    expect(reopened).toBeInstanceOf(HTMLInputElement)
    expect((reopened as HTMLInputElement).value).toBe('Fresh baseline')
    expect(paneHost.querySelector('#gd-description')).toBeInstanceOf(HTMLTextAreaElement)
    expect((paneHost.querySelector('#gd-description') as HTMLTextAreaElement).value).toBe('Kept description')
  })

  it('keeps parent labels, help and active search results in the editor that owns them', async () => {
    const nodeModule = 'node:module'
    const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
      createRequire: (url: string) => (id: string) => unknown
    }
    createRequire(import.meta.url)('../../../../frontend/js/combobox-keys.js')

    const panes = [host(), host()]
    const queries = ['Alpha', 'Beta']
    for (const [i, pane] of panes.entries()) {
      const id = 'G' + i
      const group = { id, name: id, parent: null, description: '', children: [], members: [] }
      presentPersonGroupDetail({ owner: owner('tab-' + i), host: pane, group, editing: true, generation: 1 })
    }
    await flushView()
    for (const [i, pane] of panes.entries()) {
      typeSearch(pane.querySelector<HTMLInputElement>('[data-gd-parent-search]')!, queries[i])
      const list = pane.querySelector<HTMLElement>('[data-gd-parent-results]')!
      const row = document.createElement('div')
      row.className = 'result-item'
      row.textContent = 'Group ' + queries[i]
      list.append(row)
      list.classList.remove('hidden')
      list.classList.add('is-open')
    }
    await flushView()
    for (const [i, pane] of panes.entries()) {
      const input = pane.querySelector<HTMLInputElement>('[data-gd-parent-search]')!
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      const target = (attr: string) => document.getElementById(input.getAttribute(attr)!)
      expect(target('aria-activedescendant')?.textContent).toBe('Group ' + queries[i])
      expect(target('aria-controls')).toBe(pane.querySelector('[data-gd-parent-results]'))
      expect(pane.contains(target('aria-describedby'))).toBe(true)
      expect(pane.querySelector<HTMLLabelElement>('.group-sidebar__label-with-hint label')?.control).toBe(input)
    }
  })

  it('closes the originating editor when another pane is focused', async () => {
    const closed: Array<string | undefined> = []
    const toggled: Array<string | undefined> = []
    vi.stubGlobal('closePersonGroupEdit', (target?: { tabId?: string }) => {
      closed.push(target?.tabId)
    })
    vi.stubGlobal('prksTogglePersonGroupMembersEdit', (target?: { tabId?: string }) => {
      toggled.push(target?.tabId)
    })
    const pane = owner('origin')
    pane.ui.personGroupEditing = true
    pane.getEntity = () => ({ id: 'G1', name: 'Parent Branch' })
    const paneHost = host()
    presentPersonGroupDetail({
      owner: pane,
      host: paneHost,
      group: {
        id: 'G1',
        name: 'Parent Branch',
        description: '',
        parent: null,
        children: [],
        members: [],
      },
      editing: true,
      generation: 4,
    })
    await flushView()
    const cancel = paneHost.querySelector('[data-prks-group-edit-cancel]')
    const members = paneHost.querySelector('[data-prks-group-members-toggle]')
    expect(cancel?.getAttribute('onclick')).toBeNull()
    expect(members?.getAttribute('onclick')).toBeNull()
    cancel?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    members?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(closed).toEqual(['origin'])
    expect(toggled).toEqual(['origin'])
  })

  it('shows a missing name beside the field without saving', async () => {
    const save = vi.fn()
    vi.stubGlobal('savePersonGroupEditor', save)
    const pane = owner('main')
    pane.ui.personGroupEditing = true
    pane.ui.personGroupEditSession = 1
    pane.ui.personGroupFieldBaseline = { groupId: 'G1', name: 'Branch', description: '', parent_id: '', parent_name: '' }
    pane.getEntity = () => ({ id: 'G1', name: 'Branch' })
    const paneHost = host()
    const detail = { id: 'G1', name: 'Branch', description: '', parent: null, children: [], members: [] }
    presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editing: true, generation: 4 })
    await flushView()
    const name = paneHost.querySelector<HTMLInputElement>('#gd-name')!
    name.value = '   '
    name.dispatchEvent(new Event('input', { bubbles: true }))
    ;(paneHost.querySelector('#gd-save-btn') as HTMLButtonElement).click()
    await flushView()
    expect(save).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(name)
    expect(name.getAttribute('aria-invalid')).toBe('true')
    expect(paneHost.querySelector('#gd-name-error')?.textContent).toBe('Name is required.')
    expect(name.getAttribute('aria-describedby')).toContain('gd-name-error')
    expect(paneHost.querySelector('[data-prks-edit-status]')).toBeNull()
    name.value = 'Branch'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    await flushView()
    expect(name.hasAttribute('aria-invalid')).toBe(false)
  })

  it('offers a new group on an empty page', async () => {
    const create = vi.fn()
    vi.stubGlobal('prksOpenNewGroupModalFromGroupsPage', create)
    const pane = owner('main')
    const el = host()
    presentPersonGroupsIndex({ owner: pane, host: el, items: [], generation: 1 })
    await flushView()
    expect(el.querySelector('#prks-group-library-search')).toBeNull()
    el.querySelector<HTMLButtonElement>('.prks-group-library__empty-state .prks-btn')!.click()
    expect(create).toHaveBeenCalledWith(pane)
  })

  it('names a top-level group and a missing description', async () => {
    const el = host()
    const group = { id: 'G1', name: 'Parent Branch', description: ' ', parent: null, children: [], members: [] }
    presentPersonGroupDetail({ owner: owner('main'), host: el, group, generation: 1 })
    await flushView()
    expect(el.querySelector('.group-detail__path')?.textContent).toContain('Top-level group')
    expect(el.querySelector('.group-detail__description')?.textContent).toBe('No description yet.')
  })

  it('shows on Delete that the group is being deleted', async () => {
    let finish!: () => void
    vi.stubGlobal('deletePersonGroupEditor', () => new Promise<void>((resolve) => { finish = resolve }))
    const el = host()
    const group = { id: 'G1', name: 'Parent Branch', description: '', parent: null, children: [], members: [] }
    presentPersonGroupDetail({ owner: owner('main'), host: el, group, editing: true, generation: 1 })
    await flushView()
    const button = el.querySelector<HTMLButtonElement>('#gd-delete-btn')!
    button.click()
    await flushView()
    expect(button.textContent).toContain('Deleting…')
    expect(el.querySelector('#gd-save-btn')?.textContent).not.toContain('Saving…')
    finish()
    await flushView()
    expect(button.textContent).not.toContain('Deleting…')
  })

  it('shows a refused Save inline and keeps the editor open', async () => {
    const alerts: string[] = []
    vi.stubGlobal('prksAlertMessage', (message: string) => { alerts.push(message) })
    const refusal = {
      ok: false,
      kind: 'conflict' as const,
      message: 'This group changed in another tab or on another device after you started editing.',
    }
    const save = vi.fn(async () => refusal)
    vi.stubGlobal('savePersonGroupEditor', save)
    const pane = owner('main')
    pane.ui.personGroupEditing = true
    pane.ui.personGroupEditSession = 1
    pane.ui.personGroupFieldBaseline = {
      groupId: 'G1',
      name: 'Parent Branch',
      description: '',
      parent_id: '',
      parent_name: '',
    }
    pane.getEntity = () => ({ id: 'G1', name: 'Parent Branch' })
    const paneHost = host()
    const detail = { id: 'G1', name: 'Parent Branch', description: '', parent: null, children: [], members: [] }
    presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editing: true, generation: 4 })
    await flushView()
    ;(paneHost.querySelector('#gd-save-btn') as HTMLButtonElement).click()
    await flushView()
    expect(save).toHaveBeenCalledTimes(1)
    const status = paneHost.querySelector('[data-prks-role="group-edit-status"]')
    expect(status?.getAttribute('aria-live')).toBe('polite')
    expect(status?.querySelector('[data-prks-edit-status="conflict"] .prks-op-conflict')?.textContent?.trim()).toBe('Conflict')
    expect(status?.querySelector('[data-prks-edit-status-message]')?.textContent).toBe(refusal.message)
    expect(alerts).toEqual([])
    expect(paneHost.querySelector('.group-sidebar-pane--edit')).not.toBeNull()

    save.mockResolvedValueOnce({ ok: false, kind: 'error' as const, message: 'Name is required.' } as never)
    ;(paneHost.querySelector('#gd-save-btn') as HTMLButtonElement).click()
    await flushView()
    expect(status?.querySelector('[data-prks-edit-status="error"] [data-prks-edit-status-message]')?.textContent)
      .toBe('Name is required.')

    presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editing: false, generation: 4 })
    await flushView()
    pane.ui.personGroupEditSession = 2
    presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editing: true, generation: 4 })
    await flushView()
    expect(paneHost.querySelector('[data-prks-edit-status]')).toBeNull()
  })

  it('says under the name why Edit did not open, for its own group only', async () => {
    const pane = owner('group-notice')
    const paneHost = host()
    const detail = { id: 'G1', name: 'Branch', description: '', parent: null, children: [], members: [] }
    const show = async (groupId?: string) => {
      const editNotice = groupId ? { groupId, kind: 'conflict' as const, message: 'Not current' } : null
      presentPersonGroupDetail({ owner: pane, host: paneHost, group: detail, editNotice, generation: 4 })
      await flushView()
    }
    await show()
    const notice = paneHost.querySelector('[data-prks-role="group-edit-notice"]')
    expect(notice?.getAttribute('aria-live')).toBe('polite')
    expect(notice?.textContent).toBe('')
    await show('G2')
    expect(notice?.textContent).toBe('')
    await show('G1')
    expect(notice?.querySelector('[data-prks-edit-status="conflict"]')?.textContent).toContain('Not current')
    await show()
    expect(notice?.textContent).toBe('')
  })
})
