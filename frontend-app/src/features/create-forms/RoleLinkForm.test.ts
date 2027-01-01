import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import RoleLinkForm from './RoleLinkForm.vue'

type Form = InstanceType<typeof RoleLinkForm>

interface StubWindow {
  __prksRoleModalOrigin?: { personId?: string }
  allPersons?: unknown[]
  prksSetPersonCatalogue?: (rows: unknown[]) => void
  prksOfflinePeopleFetch?: () => Promise<{ value: unknown[] | null } | null>
  prksOfflineWorksBrowseFetch?: () => Promise<{ value: unknown[] | null } | null>
  fetchPersons?: () => Promise<unknown[]>
  fetchWorks?: () => Promise<unknown[]>
  prksHydratePendingWorkMetadata?: () => Promise<void>
  prksEffectiveBrowseRows?: (rows: unknown[], projection: string) => unknown[]
  prksFocusedEntity?: (type: string) => unknown
  prksRefreshRoleCreditPicker?: (prefix: string, person: unknown) => void
  prksSetRoleCreditPickerValue?: (prefix: string, credit: string) => void
  prksBindRoleCreditPicker?: (prefix: string) => void
  prksResolveRoleCreditNameForLink?: (prefix: string, personId: string, searchId: string) => string
  prksLinkPersonFromRoleModal?: (input: unknown) => Promise<unknown>
  prksShowDuplicateRoleLinkAlert?: (roleType: string) => Promise<void>
  prksAlertDialog?: (opts: { title: string; message: string }) => Promise<void>
  prksConfirmCreateAnotherPerson?: (name: string, stillApplies: () => boolean) => Promise<boolean>
  prksGenerateEntityId?: (prefix: string) => string
  closeModals?: () => void
}

const KEYS: Array<keyof StubWindow> = [
  '__prksRoleModalOrigin',
  'allPersons',
  'prksSetPersonCatalogue',
  'prksOfflinePeopleFetch',
  'prksOfflineWorksBrowseFetch',
  'fetchPersons',
  'fetchWorks',
  'prksHydratePendingWorkMetadata',
  'prksEffectiveBrowseRows',
  'prksFocusedEntity',
  'prksRefreshRoleCreditPicker',
  'prksSetRoleCreditPickerValue',
  'prksBindRoleCreditPicker',
  'prksResolveRoleCreditNameForLink',
  'prksLinkPersonFromRoleModal',
  'prksShowDuplicateRoleLinkAlert',
  'prksAlertDialog',
  'prksConfirmCreateAnotherPerson',
  'prksGenerateEntityId',
  'closeModals',
]

function stubs(): StubWindow {
  return window as unknown as StubWindow
}

const ADA = { id: 'P1', first_name: 'Ada', last_name: 'Lovelace' }
const GRACE = { id: 'P2', first_name: 'Grace', last_name: 'Hopper' }
const WORK_A = { id: 'W1', title: 'Notes on the Engine' }
const WORK_B = { id: 'W2', title: 'Compilers' }

let wrapper: ReturnType<typeof mount> | null = null
let pickerCalls: Array<[string, unknown]> = []

function form(): Form {
  return wrapper!.vm as unknown as Form
}

function value(id: string): string {
  return (document.getElementById(id) as HTMLInputElement).value
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

beforeAll(async () => {
  // The shared combobox keyboard model the classic page loads before Vue.
  const nodeModule = 'node:module'
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire: (url: string) => (id: string) => unknown
  }
  createRequire(import.meta.url)('../../../../frontend/js/combobox-keys.js')
})

beforeEach(() => {
  document.body.innerHTML = '<div id="role-modal" class="modal"><div id="role-modal-vue"></div><div id="role-modal-footer"></div></div>'
  pickerCalls = []
  const w = stubs()
  w.prksSetPersonCatalogue = (rows) => {
    w.allPersons = rows
  }
  w.prksOfflinePeopleFetch = async () => ({ value: [ADA, GRACE] })
  w.prksOfflineWorksBrowseFetch = async () => ({ value: [WORK_A, WORK_B] })
  w.fetchPersons = vi.fn(async () => [])
  w.fetchWorks = vi.fn(async () => [])
  w.prksRefreshRoleCreditPicker = (prefix, person) => {
    pickerCalls.push([prefix, person])
  }
  w.prksBindRoleCreditPicker = vi.fn()
  w.prksResolveRoleCreditNameForLink = () => ''
  w.closeModals = vi.fn()
  window.location.hash = '#/folders'
  wrapper = mount(RoleLinkForm, { attachTo: '#role-modal-vue' })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  for (const key of KEYS) delete stubs()[key]
  window.location.hash = ''
})

describe('Link Person to Work form', () => {
  it('binds the shared credit picker under its own prefix', () => {
    expect(stubs().prksBindRoleCreditPicker).toHaveBeenCalledWith('role-link')
  })

  it('loads both catalogues together and names the Work route it opened on', async () => {
    const starts: string[] = []
    let releasePeople: (v: { value: unknown[] }) => void = () => {}
    let releaseWorks: (v: { value: unknown[] }) => void = () => {}
    stubs().prksOfflinePeopleFetch = () => {
      starts.push('people')
      return new Promise((r) => (releasePeople = r))
    }
    stubs().prksOfflineWorksBrowseFetch = () => {
      starts.push('works')
      return new Promise((r) => (releaseWorks = r))
    }
    window.location.hash = '#/works/W1'
    let settled = false
    const pending = form()
      .prepare(() => true)
      .then(() => (settled = true))
    expect(starts).toEqual(['people', 'works'])
    releasePeople({ value: [ADA] })
    await flush()
    expect(settled).toBe(false)
    releaseWorks({ value: [WORK_A] })
    await pending
    expect(value('role-work-id')).toBe('W1')
    expect(value('role-work-search')).toBe('Notes on the Engine')
    form().focusInitial()
    expect(document.activeElement?.id).toBe('role-person-search')
    expect(document.getElementById('role-person-results')?.classList.contains('hidden')).toBe(true)
    expect(stubs().allPersons).toEqual([ADA])
    expect(stubs().fetchPersons).not.toHaveBeenCalled()
  })

  it('falls back to the plain reads and to the focused Work', async () => {
    stubs().prksOfflinePeopleFetch = async () => ({ value: null })
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: null })
    stubs().fetchPersons = vi.fn(async () => [ADA])
    stubs().fetchWorks = vi.fn(async () => [WORK_B])
    stubs().prksFocusedEntity = () => ({ id: 'W1', title: 'Focused Work' })
    await form().prepare(() => true)
    expect(stubs().fetchPersons).toHaveBeenCalledTimes(1)
    expect(stubs().fetchWorks).toHaveBeenCalledTimes(1)
    expect(value('role-work-id')).toBe('W1')
    expect(value('role-work-search')).toBe('Focused Work')
  })

  it('names the Person route without inventing a File', async () => {
    window.location.hash = '#/people/P2'
    await form().prepare(() => true)
    expect(value('role-person-id')).toBe('P2')
    expect(value('role-person-search')).toBe('Grace Hopper')
    expect(pickerCalls.at(-1)).toEqual(['role-link', GRACE])
    expect(value('role-work-id')).toBe('')
    form().focusInitial()
    expect(document.activeElement?.id).toBe('role-work-search')
    expect(document.getElementById('role-work-results')?.classList.contains('hidden')).toBe(true)
    const file = document.getElementById('role-work-search') as HTMLInputElement
    file.value = 'comp'
    file.dispatchEvent(new Event('input'))
    await flush()
    expect(document.getElementById('role-work-results')?.textContent).toContain('Compilers')
  })

  it.each([
    ['#/people/P2', 'work', 'Compilers'],
    ['#/works/W1', 'person', 'Grace Hopper'],
  ])('opens the initially focused picker on the first click from %s', async (hash, picker, choice) => {
    window.location.hash = hash
    await form().prepare(() => true)
    form().focusInitial()
    const input = document.getElementById(`role-${picker}-search`) as HTMLInputElement
    const results = document.getElementById(`role-${picker}-results`)!
    expect(document.activeElement).toBe(input)
    expect(results.classList.contains('hidden')).toBe(true)
    input.click()
    await flush()
    expect(results.classList.contains('is-open')).toBe(true)
    expect(results.textContent).toContain(choice)
  })

  it.each(['#/people/P1', '#/works/W1'])('uses the initiating profile instead of Main at %s', async (hash) => {
    window.location.hash = hash
    stubs().prksFocusedEntity = () => WORK_A
    stubs().__prksRoleModalOrigin = { personId: 'P2' }
    await form().prepare(() => true)
    expect(value('role-person-id')).toBe('P2')
    expect(value('role-person-search')).toBe('Grace Hopper')
    expect(pickerCalls.at(-1)).toEqual(['role-link', GRACE])
    expect(value('role-work-id')).toBe('')
  })

  it('a newer opening drops an older load', async () => {
    let release: (v: { value: unknown[] }) => void = () => {}
    stubs().prksOfflineWorksBrowseFetch = () => new Promise((r) => (release = r))
    window.location.hash = '#/works/W1'
    const older = form().prepare(() => true)
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [WORK_B] })
    window.location.hash = '#/folders'
    await form().prepare(() => true)
    release({ value: [WORK_A] })
    await older
    expect(value('role-work-id')).toBe('')
  })

  it('names each clear button after its own search field', async () => {
    await form().prepare(() => true)
    for (const [id, text] of [['role-person-search', 'gra'], ['role-work-search', 'comp']] as const) {
      const input = document.getElementById(id) as HTMLInputElement
      input.value = text
      input.dispatchEvent(new Event('input'))
    }
    await flush()
    const labels = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label]')]
      .map((button) => button.getAttribute('aria-label'))
    expect(labels).toEqual(expect.arrayContaining(['Clear Person search', 'Clear File search']))
  })

  it('puts an exact title first even when the query ends with a space', async () => {
    await form().prepare(() => true)
    const work = document.getElementById('role-work-search') as HTMLInputElement
    work.value = 'Compilers '
    work.dispatchEvent(new Event('input'))
    await flush()
    const rows = document.querySelectorAll('#role-work-results .result-item:not(.no-results)')
    expect(rows[0]?.textContent?.trim()).toBe('Compilers')
  })

  it('offers no other file or person in place of a choice that the catalogue lacks', async () => {
    await form().prepare(() => true)
    ;(document.getElementById('role-work-id') as HTMLInputElement).value = 'W9'
    const work = document.getElementById('role-work-search') as HTMLInputElement
    work.value = 'Focused Work'
    work.focus()
    await flush()
    expect(document.querySelectorAll('#role-work-results .result-item:not(.no-results)')).toHaveLength(0)

    ;(document.getElementById('role-person-id') as HTMLInputElement).value = 'P9'
    const person = document.getElementById('role-person-search') as HTMLInputElement
    person.value = 'Gone Person'
    person.focus()
    await flush()
    expect(document.querySelectorAll('#role-person-results .result-item--person-pick')).toHaveLength(0)
  })

  it('finds a file typed without its accents, with the spelling typed first', async () => {
    stubs().prksOfflineWorksBrowseFetch = async () => ({
      value: ['Škola mišljenja', 'Škola', 'Skola'].map(title => ({ id: title, title })),
    })
    await form().prepare(() => true)
    const work = document.getElementById('role-work-search') as HTMLInputElement
    work.value = 'skola'
    work.dispatchEvent(new Event('input'))
    await flush()
    const rows = document.querySelectorAll('#role-work-results .result-item:not(.no-results)')
    expect([...rows].map(row => row.textContent?.trim())).toEqual(['Skola', 'Škola', 'Škola mišljenja'])
  })

  it('picks a person and a file from their lists', async () => {
    await form().prepare(() => true)
    const person = document.getElementById('role-person-search') as HTMLInputElement
    person.value = 'gra'
    person.dispatchEvent(new Event('input'))
    await flush()
    const personRows = document.querySelectorAll('#role-person-results .result-item--person-pick')
    expect([...personRows].map((row) => row.textContent?.trim())).toContain('Grace Hopper')
    const create = document.querySelector('#role-person-results .result-item--create')!
    expect(create.textContent).toContain('"gra"')
    const grace = [...personRows].find((row) => row.textContent?.includes('Grace'))!
    grace.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await flush()
    expect(value('role-person-id')).toBe('P2')
    expect(pickerCalls.at(-1)).toEqual(['role-link', GRACE])

    const work = document.getElementById('role-work-search') as HTMLInputElement
    work.value = 'comp'
    work.dispatchEvent(new Event('input'))
    await flush()
    const rows = document.querySelectorAll('#role-work-results .result-item:not(.no-results)')
    expect([...rows].map((row) => row.textContent?.trim())).toEqual(['Compilers'])
    rows[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await flush()
    expect(value('role-work-id')).toBe('W2')
    expect(value('role-work-search')).toBe('Compilers')
  })

  it('puts exact labels first, preserves ties and clears each selection independently', async () => {
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [
      { id: 'W3', title: 'Early compilers' },
      { ...WORK_B, year: '1960' },
      { id: 'W4', title: 'Compilers', year: '1975' },
    ] })
    stubs().prksOfflinePeopleFetch = async () => ({ value: [{ ...ADA, id: 'P3', last_name: 'Lovelace Lane' }, ADA] })
    await form().prepare(() => true)
    for (const [kind, query] of [['person', 'ada lovelace'], ['work', 'compilers']]) {
      const field = document.getElementById(`role-${kind}-search`) as HTMLInputElement
      field.value = query
      field.dispatchEvent(new Event('input'))
      await flush()
      const rows = document.querySelectorAll(`#role-${kind}-results .result-item:not(.result-item--create)`)
      if (kind === 'work') {
        expect([...rows].map(row => row.querySelector('.role-link-year')?.textContent)).toEqual(['1960', '1975', undefined])
      }
      rows[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      await flush()
    }
    expect(value('role-person-id')).toBe('P1')
    expect(value('role-work-id')).toBe('W2')
    expect(value('role-work-search')).toBe('Compilers')
    document.querySelector<HTMLButtonElement>('#role-person-search + button')!.click()
    await flush()
    expect(value('role-person-id')).toBe('')
    expect(pickerCalls.at(-1)).toEqual(['role-link', null])
    expect(value('role-work-id')).toBe('W2')
    document.querySelector<HTMLButtonElement>('#role-work-search + button')!.click()
    await flush()
    expect(value('role-work-id')).toBe('')
    expect(value('role-work-search')).toBe('')
    expect(document.activeElement?.id).toBe('role-work-search')
  })

  it('keeps the announced row and the Enter pick the same when an exact match moves first', async () => {
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [
      { id: 'W5', title: 'Advanced Compilers' },
      WORK_B,
    ] })
    stubs().prksOfflinePeopleFetch = async () => ({ value: [{ ...ADA, id: 'P3', last_name: 'Lovelace Lane' }, ADA] })
    await form().prepare(() => true)
    for (const [kind, narrow, broad, idField] of [
      ['work', 'Advanced Compilers', 'Compilers', 'role-work-id'],
      ['person', 'Ada Lovelace Lane', 'Ada Lovelace', 'role-person-id'],
    ]) {
      const field = document.getElementById(`role-${kind}-search`) as HTMLInputElement
      field.focus()
      for (const query of [narrow, broad]) {
        field.value = query
        field.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
      }
      const ids = [...document.querySelectorAll(`#role-${kind}-results .result-item`)].map((row) => row.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (let i = 0; i < 2; i++) {
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      }
      const announced = document.getElementById(field.getAttribute('aria-activedescendant') ?? '')
      expect(announced?.textContent).toContain(narrow)
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await flush()
      expect(value(idField)).toBe(kind === 'work' ? 'W5' : 'P3')
    }
  })

  it('lists files with their pending local edits applied', async () => {
    let hydrated = false
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [{ ...WORK_B, year: 1960 }] })
    stubs().prksHydratePendingWorkMetadata = vi.fn(async () => { hydrated = true })
    stubs().prksEffectiveBrowseRows = (rows, projection) => {
      expect(projection).toBe('works-browse')
      return hydrated ? rows.map((row) => ({ ...(row as object), year: 1975 })) : rows
    }
    await form().prepare(() => true)
    const work = document.getElementById('role-work-search') as HTMLInputElement
    work.value = 'comp'
    work.dispatchEvent(new Event('input'))
    await flush()
    expect(document.querySelector('#role-work-results .role-link-year')?.textContent).toBe('1975')
  })

  it('changing the selected person clears the id and previous file credit', async () => {
    window.location.hash = '#/people/P1'
    await form().prepare(() => true)
    expect(value('role-person-id')).toBe('P1')
    expect(pickerCalls.at(-1)).toEqual(['role-link', ADA])
    const person = document.getElementById('role-person-search') as HTMLInputElement
    person.value = 'Ad'
    person.dispatchEvent(new Event('input'))
    expect(value('role-person-id')).toBe('')
    expect(pickerCalls.at(-1)).toEqual(['role-link', null])
  })

  it('the role is a radio group mirrored into the hidden field', async () => {
    await form().prepare(() => true)
    expect(value('role-type')).toBe('Author')
    const group = document.querySelector<HTMLElement>('#role-role-seg-mount [role="radiogroup"]')!
    const buttons = group.querySelectorAll<HTMLButtonElement>('.prks-segmented__btn')
    expect([...buttons].map((b) => b.dataset.value)).toEqual([
      'Author',
      'Editor',
      'Reviewer',
      'Mentioned',
      'Translator',
      'Introduction',
      'Foreword',
      'Afterword',
      'Interviewee',
      'Interviewer',
      'Recipient',
    ])
    group.querySelector<HTMLButtonElement>('[data-value="Reviewer"]')!.click()
    await nextTick()
    expect(value('role-type')).toBe('Reviewer')
    expect(group.querySelector('[data-value="Reviewer"]')?.getAttribute('aria-checked')).toBe('true')
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await nextTick()
    expect(value('role-type')).toBe('Mentioned')
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    await nextTick()
    expect(value('role-type')).toBe('Author')
  })

  it('asks for both ends before linking', async () => {
    const link = vi.fn()
    stubs().prksLinkPersonFromRoleModal = link
    await form().prepare(() => true)
    ;(document.getElementById('save-role-btn') as HTMLButtonElement).click()
    await flush()
    expect(link).not.toHaveBeenCalled()
    expect(document.getElementById('role-link-error')?.textContent).toBe('Choose a person and a file.')
  })

  it('links with the picked ids, role and credit, then closes and settles', async () => {
    const settle = vi.fn()
    const link = vi.fn(async () => ({ code: 'saved', maySettle: () => true, settle }))
    stubs().prksLinkPersonFromRoleModal = link
    stubs().prksResolveRoleCreditNameForLink = (prefix, personId, searchId) =>
      prefix === 'role-link' && personId === 'P1' && searchId === 'role-person-search' ? ' Countess ' : ''
    await form().prepare(() => true)
    // E2E fills the hidden ids directly, as the classic dialog allowed.
    ;(document.getElementById('role-person-id') as HTMLInputElement).value = 'P1'
    ;(document.getElementById('role-work-id') as HTMLInputElement).value = 'W1'
    document.querySelector<HTMLButtonElement>('#role-role-seg-mount [data-value="Editor"]')!.click()
    await nextTick()
    ;(document.getElementById('save-role-btn') as HTMLButtonElement).click()
    await flush()
    expect(link).toHaveBeenCalledWith({ person_id: 'P1', work_id: 'W1', role_type: 'Editor', credit_name: 'Countess', new_person: null })
    expect(stubs().closeModals).toHaveBeenCalledTimes(1)
    expect(settle).toHaveBeenCalledTimes(1)
  })

  it('names a duplicate link by its role', async () => {
    const duplicate = vi.fn(async () => {})
    stubs().prksShowDuplicateRoleLinkAlert = duplicate
    stubs().prksLinkPersonFromRoleModal = vi.fn(async () => ({ code: 'duplicate', maySettle: () => true }))
    await form().prepare(() => true)
    ;(document.getElementById('role-person-id') as HTMLInputElement).value = 'P1'
    ;(document.getElementById('role-work-id') as HTMLInputElement).value = 'W1'
    document.querySelector<HTMLButtonElement>('#role-role-seg-mount [data-value="Reviewer"]')!.click()
    await nextTick()
    ;(document.getElementById('save-role-btn') as HTMLButtonElement).click()
    await flush()
    expect(duplicate).toHaveBeenCalledWith('Reviewer')
    expect(stubs().closeModals).not.toHaveBeenCalled()
    expect((document.getElementById('save-role-btn') as HTMLButtonElement).disabled).toBe(false)
  })

  it('an older failure neither alerts nor frees a newer opening', async () => {
    let release: (v: unknown) => void = () => {}
    stubs().prksLinkPersonFromRoleModal = vi.fn(
      () => new Promise((r) => (release = r)),
    ) as unknown as StubWindow['prksLinkPersonFromRoleModal']
    const alerts: string[] = []
    stubs().prksAlertDialog = async (opts) => {
      alerts.push(opts.message)
    }
    await form().prepare(() => true)
    ;(document.getElementById('role-person-id') as HTMLInputElement).value = 'P1'
    ;(document.getElementById('role-work-id') as HTMLInputElement).value = 'W1'
    const button = document.getElementById('save-role-btn') as HTMLButtonElement
    button.click()
    await flush()
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain('Linking')
    // A newer opening starts its own Save.
    await form().prepare(() => true)
    expect(button.disabled).toBe(false)
    ;(document.getElementById('role-person-id') as HTMLInputElement).value = 'P1'
    ;(document.getElementById('role-work-id') as HTMLInputElement).value = 'W1'
    const olderRelease = release
    button.click()
    await flush()
    expect(button.disabled).toBe(true)
    olderRelease({ code: 'failed', maySettle: () => false })
    await flush()
    expect(alerts).toEqual([])
    expect(stubs().closeModals).not.toHaveBeenCalled()
    expect(button.disabled).toBe(true)
  })

  async function type(id: string, text: string): Promise<HTMLInputElement> {
    const input = document.getElementById(id) as HTMLInputElement
    input.value = text
    input.dispatchEvent(new Event('input'))
    await flush()
    return input
  }

  async function press(selector: string): Promise<void> {
    document.querySelector(selector)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await flush()
  }

  const NOTE = /together with the link/

  it('keeps a typed person in the form and creates them with the link', async () => {
    const link = vi.fn(async (_input: unknown) => ({ code: 'linked', maySettle: () => true }))
    stubs().prksLinkPersonFromRoleModal = link
    stubs().prksGenerateEntityId = () => 'P-new'
    await form().prepare(() => true)
    await type('role-person-search', 'Novel, Nora')
    await press('#role-person-results .result-item--create')
    expect(value('role-person-search')).toBe('Nora Novel')
    expect(value('role-person-id')).toBe('P-new')
    expect(document.getElementById('role-person-new')!.textContent).toMatch(NOTE)
    expect(link).not.toHaveBeenCalled()
    ;(document.getElementById('role-work-id') as HTMLInputElement).value = 'W1'
    document.querySelector<HTMLButtonElement>('#save-role-btn')!.click()
    await flush()
    expect(link.mock.calls[0][0]).toMatchObject({
      person_id: 'P-new', work_id: 'W1',
      new_person: { id: 'P-new', first_name: 'Nora', last_name: 'Novel' },
    })
  })

  it('forgets a typed person when another name is typed or picked', async () => {
    stubs().prksGenerateEntityId = () => 'P-new'
    await form().prepare(() => true)
    await type('role-person-search', 'Nora Novel')
    await press('#role-person-results .result-item--create')
    await type('role-person-search', 'Grace')
    expect(value('role-person-id')).toBe('')
    expect(document.getElementById('role-person-new')!.textContent).toBe('')
    await press('#role-person-results .result-item--person-pick')
    expect(value('role-person-id')).toBe('P2')
    expect(document.getElementById('role-person-new')!.textContent).toBe('')
  })

  it('keeps a typed person first in the list, on Enter and after an abandoned search', async () => {
    stubs().prksGenerateEntityId = () => 'P-new'
    await form().prepare(() => true)
    const search = document.getElementById('role-person-search') as HTMLInputElement
    const escape = () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    search.focus()
    await type('role-person-search', 'Nora Novel')
    await press('#role-person-results .result-item--create')
    await type('role-person-search', 'Grace')
    escape()
    await flush()
    expect(value('role-person-id')).toBe('P-new')
    expect(document.getElementById('role-person-new')!.textContent).toMatch(NOTE)
    search.click()
    await flush()
    const rows = document.querySelectorAll('#role-person-results .result-item')
    expect([...rows].map((row) => row.getAttribute('aria-current'))).toEqual(['true', null, null])
    expect(rows[0].textContent).toContain('Nora Novel')
    await press('#role-person-results .result-item')
    expect(value('role-person-id')).toBe('P-new')
    expect(document.getElementById('role-person-new')!.textContent).toMatch(NOTE)
  })

  it('puts the name on file back with the person', async () => {
    const setCredit = vi.fn()
    stubs().prksSetRoleCreditPickerValue = setCredit
    await form().prepare(() => true)
    const search = document.getElementById('role-person-search') as HTMLInputElement
    await type('role-person-search', 'Ada')
    await press('#role-person-results .result-item--person-pick')
    ;(document.getElementById('role-link-credit-input') as HTMLInputElement).value = 'A. A. L.'
    search.focus()
    await type('role-person-search', 'Grace')
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(value('role-person-id')).toBe('P1')
    expect(setCredit).toHaveBeenLastCalledWith('role-link', 'A. A. L.')
  })

  it('applies no typed person once its dialog is dismissed', async () => {
    let answer: (create: boolean) => void = () => {}
    stubs().prksConfirmCreateAnotherPerson = () => new Promise((resolve) => { answer = resolve })
    stubs().prksGenerateEntityId = () => 'P-new'
    let shown = true
    await form().prepare(() => shown)
    await type('role-person-search', 'New Person')
    await press('#role-person-results .result-item--create')
    shown = false
    answer(true)
    await flush()
    expect(value('role-person-id')).toBe('')
  })

  it('takes no other pick while it asks about a person of the same name', async () => {
    let answer: (create: boolean) => void = () => {}
    stubs().prksConfirmCreateAnotherPerson = () => new Promise((resolve) => { answer = resolve })
    await form().prepare(() => true)
    const person = await type('role-person-search', 'Gra')
    const grace = [...document.querySelectorAll('#role-person-results .result-item--person-pick')]
      .find((row) => row.textContent?.includes('Grace'))!
    await press('#role-person-results .result-item--create')
    person.dispatchEvent(new Event('focus'))
    grace.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await flush()
    expect(value('role-person-id')).toBe('')
    expect(document.getElementById('role-person-results')!.classList.contains('is-open')).toBe(false)
    answer(false)
    await flush()
    expect(value('role-person-id')).toBe('')
    person.dispatchEvent(new Event('focus'))
    await flush()
    expect(document.getElementById('role-person-results')!.classList.contains('is-open')).toBe(true)
  })

  it('focuses Person without opening its list, and Escape closes an open list first', async () => {
    await form().prepare(() => true)
    form().focusInitial()
    expect(document.activeElement?.id).toBe('role-person-search')
    expect(document.getElementById('role-person-results')?.classList.contains('hidden')).toBe(true)
    expect(form().closeOpenList()).toBe(false)
    const work = document.getElementById('role-work-search') as HTMLInputElement
    work.dispatchEvent(new Event('focus'))
    await flush()
    expect(document.getElementById('role-work-results')?.classList.contains('hidden')).toBe(false)
    expect(form().closeOpenList()).toBe(true)
    await nextTick()
    expect(document.getElementById('role-work-results')?.classList.contains('hidden')).toBe(true)
  })
})
