import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import {
  PEOPLE_RETAIN_SURFACE_KEY,
  presentPeopleIndex,
  presentPersonDetail,
  resetPeopleSessionForTests,
} from './session'

afterEach(() => {
  resetPeopleSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.openModal
  delete window.prksNavigate
  delete window.openPersonProfileEdit
  delete window.closePersonProfileEdit
  delete window.savePersonProfileDraft
  delete window.deletePerson
  delete window.prksTogglePersonWorksEdit
  delete window.prksRemoveWorkRoleLink
  delete window.prksBindPersonProfileDraft
  delete window.prksTabContextIsFocused
  delete window.prksIcon
  delete window.prksInitLazyWorkThumbs
  delete window.prksOpenNewPersonModalFromPeoplePage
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

function owner(tabId = 'tab') {
  return {
    tabId,
    isCurrent: () => true,
    lastResolvedRoute: { name: 'person' as const, params: { personId: 'P1' } },
    ui: {
      personDetailEditing: false,
      personEditSession: 0,
      personProfileDraft: null as null | Record<string, unknown>,
      personWorksEditing: false,
    },
    getEntity: () => ({ id: 'P1', groups: [] as { id: string; name: string }[] }),
    setEntity: () => undefined,
  }
}

const ada = {
  id: 'P1',
  first_name: 'Ada',
  last_name: 'Lovelace',
  aliases: 'A. Lovelace',
  about: 'Mathematician and writer',
  birth_date: '1815',
  death_date: '1852',
  assigned_roles: ['Author'],
  groups: [{ id: 'G1', name: 'Analysts' }],
}

const grace = {
  id: 'P2',
  first_name: 'Grace',
  last_name: 'Hopper',
  aliases: '',
  about: 'Compiler',
  birth_date: '',
  death_date: '',
  assigned_roles: ['Reviewer'],
  groups: [],
}

describe('People route surface', () => {
  it('renders ready, empty, and unavailable indexes independently', () => {
    window.openModal = vi.fn()
    window.prksOpenNewPersonModalFromPeoplePage = vi.fn()
    const main = owner('main')
    const secondary = owner('side')
    const mainHost = host()
    const sideHost = host()
    presentPeopleIndex({
      owner: main,
      host: mainHost,
      items: [ada],
      generation: 4,
      shell: true,
    })
    presentPeopleIndex({
      owner: secondary,
      host: sideHost,
      items: [],
      generation: 1,
      shell: false,
    })
    expect(mainHost.textContent).toContain('Ada Lovelace')
    expect(mainHost.textContent).toContain('Mathematician and writer')
    expect(mainHost.querySelector('#prks-people-header-new')?.className).toContain('prks-btn--primary')
    expect(mainHost.querySelector('#prks-people-empty-new')).toBeNull()
    expect(sideHost.textContent).toContain('No people yet.')
    expect(sideHost.querySelector('#prks-people-empty-new')?.getAttribute('data-prks-role')).toBe(
      'person-create-control',
    )
    expect(sideHost.querySelector('#prks-people-header-new')?.className).toContain('prks-btn--secondary')
    expect(sideHost.querySelector('#prks-people-header-new')?.getAttribute('data-prks-role')).toBeNull()
    sideHost.querySelector<HTMLButtonElement>('#prks-people-empty-new')?.click()
    expect(window.prksOpenNewPersonModalFromPeoplePage).toHaveBeenCalledWith(secondary)
    expect(window.openModal).not.toHaveBeenCalled()
    expect(readRouteSurface(main)?.ownsMainShell).toBe(true)
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
    expect(readRouteSurface(secondary)?.canonicalHash).toBe('#/people')

    presentPeopleIndex({
      owner: main,
      host: mainHost,
      availability: 'unavailable',
      items: [ada],
      generation: 5,
    })
    expect(mainHost.querySelector('[data-prks-role="offline-unavailable"]')?.textContent).toContain(
      'We will load People as soon as the connection is back.',
    )
    expect(mainHost.textContent).toContain('People not available offline')
    expect(mainHost.textContent).not.toContain('Ada Lovelace')
    expect(sideHost.textContent).toContain('No people yet.')
  })

  it('explains an alias hit, opens the only match and clears back to the search field', async () => {
    window.prksNavigate = vi.fn()
    const el = host()
    presentPeopleIndex({ owner: owner('p'), host: el, items: [ada, grace], generation: 1 })
    const search = el.querySelector<HTMLInputElement>('#prks-people-library-search')!
    const type = async (value: string) => {
      search.value = value
      search.dispatchEvent(new Event('input'))
      await nextTick()
    }
    await type('a')
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(window.prksNavigate).not.toHaveBeenCalled()
    await type('a. love')
    expect(el.textContent).toContain('Alias · A. Lovelace')
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
    expect(window.prksNavigate).not.toHaveBeenCalled()
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(window.prksNavigate).toHaveBeenCalledWith('#/people/P1', { tabId: 'p' })
    el.querySelector<HTMLButtonElement>('#prks-people-library-search-clear')!.click()
    await nextTick()
    expect(document.activeElement).toBe(search)
    expect(el.querySelectorAll('.prks-people-list__row')).toHaveLength(2)
  })

  it('filters a role view from the same collection and keeps search local', async () => {
    window.prksNavigate = vi.fn()
    const pane = owner()
    const el = host()
    presentPeopleIndex({
      owner: pane,
      host: el,
      items: [{ ...ada, assigned_roles: ['Author', 'Editor'] }, grace],
      roleFilter: 'Author',
      generation: 2,
    })
    expect(el.textContent).toContain('Authors')
    expect(el.querySelector('.prks-people-list__roles')?.textContent).toBe('Editor')
    expect(el.querySelector('[data-prks-role="person-group-link"]')?.getAttribute('href')).toBe('#/people/groups/G1')
    expect(el.textContent).toContain('Ada Lovelace')
    expect(el.textContent).not.toContain('Grace Hopper')
    expect(el.textContent).toContain('Analysts')
    const search = el.querySelector<HTMLInputElement>('#prks-people-library-search')
    expect(search).not.toBeNull()
    if (!search) return
    search.value = 'nope'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(el.textContent).toContain('No people match your search.')
    presentPeopleIndex({
      owner: pane,
      host: el,
      items: [ada, grace],
      roleFilter: 'Reviewer',
      generation: 3,
    })
    await nextTick()
    expect(search.value).toBe('')
    await nextTick()
    expect(el.textContent).toContain('Grace Hopper')
    expect(el.textContent).not.toContain('Ada Lovelace')
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/people/role/Reviewer')
  })

  it('shows an unknown role without a second list', () => {
    const pane = owner()
    const el = host()
    presentPeopleIndex({
      owner: pane,
      host: el,
      unknownRole: true,
      items: [ada],
      roleFilter: 'NotARole',
      generation: 1,
    })
    expect(el.textContent).toContain('Unknown role filter.')
    expect(el.textContent).not.toContain('Ada Lovelace')
  })

  it('activates an index row on Enter', () => {
    const pane = owner('main')
    const el = host()
    presentPeopleIndex({ owner: pane, host: el, items: [ada], generation: 1 })
    const row = el.querySelector<HTMLElement>('[data-prks-route="#/people/P1"]')
    expect(row?.getAttribute('role')).toBe('link')
    expect(row?.getAttribute('tabindex')).toBe('0')
    const clicks = vi.fn()
    row?.addEventListener('click', clicks)
    row?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(clicks).toHaveBeenCalledOnce()
  })

  it('repaints the missing last name message and an untitled Work name when the language changes', async () => {
    window.prksBindPersonProfileDraft = vi.fn()
    window.savePersonProfileDraft = vi.fn()
    const pane = owner()
    pane.ui.personDetailEditing = true
    pane.ui.personWorksEditing = true
    const el = host()
    window.prksI18n!.setPreference('en-XA')
    try {
      presentPersonDetail({
        owner: pane,
        host: el,
        person: { ...ada, works: [{ id: 'W1', title: '', role_type: 'Author', order_index: '0' }] },
        editing: true,
        worksEditing: true,
        generation: 1,
      })
      await flushView()
      const last = el.querySelector<HTMLInputElement>('#pd-last-name')
      if (!last) throw new Error('editor missing')
      let describedOnFocus = false
      last.addEventListener('focus', () => {
        describedOnFocus = last.getAttribute('aria-invalid') === 'true' &&
          last.getAttribute('aria-describedby') === 'pd-name-error' && !!el.querySelector('#pd-name-error')?.textContent
      }, { once: true })
      last.value = ''
      last.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      el.querySelector<HTMLButtonElement>('#pd-save-btn')?.click()
      await flushView()
      const status = () => el.querySelector('[data-prks-role="person-save-status"]')?.textContent?.trim()
      const unlink = () => el.querySelector('.person-profile__card-unlink')?.getAttribute('aria-label')
      expect(status()).toContain('⟦')
      expect(unlink()).toContain('⟦')
      window.prksI18n!.setPreference('en')
      await flushView()
      expect(status()).toBe('Last name is required.')
      expect(document.activeElement).toBe(last)
      expect(describedOnFocus).toBe(true)
      expect(last.getAttribute('aria-describedby')).toBe('pd-name-error')
      expect(last.getAttribute('aria-invalid')).toBe('true')
      last.value = 'Lovelace'
      last.dispatchEvent(new Event('input', { bubbles: true }))
      await flushView()
      expect(status()).toBeUndefined()
      expect(last.hasAttribute('aria-invalid')).toBe(false)
      expect(unlink()).toBe('Unlink Untitled (Author)')
      expect(window.savePersonProfileDraft).not.toHaveBeenCalled()
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  it('shows an invalid changed date beside its field and keeps the draft unsaved', async () => {
    window.prksBindPersonProfileDraft = vi.fn()
    window.savePersonProfileDraft = vi.fn()
    vi.stubGlobal('parsePersonBirthDeathField', (text: string) => (/^-?\d{1,4}$/.test(text.trim()) ? text.trim() : null))
    const pane = owner()
    pane.ui.personDetailEditing = true
    const el = host()
    presentPersonDetail({ owner: pane, host: el, person: ada, editing: true, generation: 1 })
    await flushView()
    const death = el.querySelector<HTMLInputElement>('#pd-death-date')!
    death.value = '31/02/1852'
    death.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    el.querySelector<HTMLButtonElement>('#pd-save-btn')?.click()
    await flushView()
    expect(window.savePersonProfileDraft).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(death)
    expect(death.getAttribute('aria-invalid')).toBe('true')
    expect(el.querySelector('#pd-death-date-error')?.textContent).toBe('Enter a valid date of death.')
    expect(death.getAttribute('aria-describedby')).toContain('pd-death-date-error')
    const help = el.querySelector('#pd-date-help')?.textContent
    expect(help).toBe('Use dd/mm/yyyy, a year, or -428 for 428 BCE.')
    expect(death.getAttribute('aria-describedby')).toContain('pd-date-help')
    expect(el.querySelector('#pd-birth-date')?.getAttribute('aria-describedby')).toContain('pd-date-help')
    expect(el.querySelector('#pd-birth-date')?.hasAttribute('aria-invalid')).toBe(false)
    death.value = '1852'
    death.dispatchEvent(new Event('input', { bubbles: true }))
    await flushView()
    expect(death.hasAttribute('aria-invalid')).toBe(false)
    expect(el.querySelector('#pd-death-date-error')).toBeNull()
  })

  it('renders detail states from the projection', () => {
    const pane = owner()
    const el = host()
    presentPersonDetail({
      owner: pane,
      host: el,
      person: {
        ...ada,
        death_date: '',
        works: [{ id: 'W1', title: 'Notes', role_type: 'Author', order_index: '0', subtitle: 'Author' }],
        link_wikipedia: 'https://example.test/wiki',
      },
      editing: false,
      generation: 1,
    })
    expect(el.textContent).toContain('Ada Lovelace')
    expect(el.textContent).toContain('Born 1815')
    expect(el.textContent).toContain('Mathematician and writer')
    expect(el.textContent).toContain('Analysts')
    expect(el.textContent).toContain('Notes')
    expect(el.querySelector('[data-prks-role="person-group-link"]')?.getAttribute('href')).toBe('#/people/groups/G1')
    expect(el.querySelector('img.person-portrait')).toBeNull()
    expect(el.querySelector('.person-panel-edit')).toBeNull()

    presentPersonDetail({
      owner: pane,
      host: el,
      availability: 'unavailable',
      person: ada,
      personId: 'P1',
      generation: 2,
    })
    expect(el.textContent).toContain('Person not available offline')
    expect(el.textContent).not.toContain('Mathematician')

    presentPersonDetail({
      owner: pane,
      host: el,
      availability: 'not-found',
      person: null,
      personId: 'missing',
      generation: 3,
    })
    expect(el.textContent).toContain('Person not found')
    expect(el.textContent).not.toContain('not available offline')
  })

  it('opens and closes the relationship editor from one button', async () => {
    window.prksTogglePersonWorksEdit = vi.fn()
    const person = { ...ada, works: [{ id: 'W1', title: 'Notes', role_type: 'Author', order_index: '0', subtitle: 'Author' }] }
    const pane = owner()
    const el = host()
    const button = () => el.querySelector<HTMLButtonElement>('.person-profile__works-action')!
    presentPersonDetail({ owner: pane, host: el, person, generation: 1 })
    expect(button().textContent?.trim()).toBe('Edit relationships')
    button().click()
    expect(window.prksTogglePersonWorksEdit).toHaveBeenCalledTimes(1)
    presentPersonDetail({ owner: pane, host: el, person, worksEditing: true, generation: 1 })
    await flushView()
    expect(button().textContent?.trim()).toBe('Done')
    button().click()
    expect(window.prksTogglePersonWorksEdit).toHaveBeenCalledTimes(2)
  })

  it('requests the portrait and thumbnails for a server read and none for a cached one', () => {
    const person = {
      ...ada,
      image_url: 'https://example.test/ada.jpg',
      works: [{ id: 'W1', title: 'Notes', role_type: 'Author', order_index: '0', file_path: '/api/assets/AS-w1-pdf/content' }],
    }
    const init = vi.fn()
    window.prksInitLazyWorkThumbs = init
    const images = [false, true].map((offlineCached) => {
      init.mockClear()
      const el = host()
      presentPersonDetail({ owner: owner(), host: el, person, editing: false, offlineCached, generation: 1 })
      const kinds = [...el.querySelectorAll('img')].map((img) => (img.classList.contains('person-portrait') ? 'portrait' : 'thumbnail'))
      return { kinds, inits: init.mock.calls.length }
    })
    expect(images).toEqual([{ kinds: ['portrait', 'thumbnail'], inits: 1 }, { kinds: [], inits: 0 }])
  })

  it('saves only fields that differ from the edit baseline', async () => {
    const saved: unknown[] = []
    window.savePersonProfileDraft = vi.fn(async (...args) => {
      saved.push(args)
      return { ok: true, message: '' }
    })
    window.prksBindPersonProfileDraft = vi.fn()
    const pane = owner()
    pane.ui.personDetailEditing = true
    const el = host()
    presentPersonDetail({
      owner: pane,
      host: el,
      person: ada,
      editing: true,
      generation: 1,
    })
    await flushView()
    const first = el.querySelector<HTMLInputElement>('#pd-first-name')
    const about = el.querySelector<HTMLTextAreaElement>('#pd-about')
    expect(first?.value).toBe('Ada')
    expect(about?.value).toBe('Mathematician and writer')
    if (!first) throw new Error('editor missing')
    first.value = 'Augusta'
    first.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    presentPersonDetail({
      owner: pane,
      host: el,
      person: { ...ada, about: 'Refreshed biography' },
      editing: true,
      generation: 2,
    })
    await flushView()
    expect(el.querySelector<HTMLInputElement>('#pd-first-name')?.value).toBe('Augusta')
    expect(el.querySelector<HTMLTextAreaElement>('#pd-about')?.value).toBe('Mathematician and writer')
    el.querySelector<HTMLButtonElement>('#pd-save-btn')?.click()
    await flushView()
    expect(window.savePersonProfileDraft).toHaveBeenCalledOnce()
    const draft = saved[0] as unknown[]
    expect(draft[2]).toMatchObject({ first_name: 'Augusta', about: 'Mathematician and writer' })
    expect(draft[3]).toMatchObject({ first_name: 'Ada', about: 'Mathematician and writer' })
    expect(draft[7]).toBe(2)
  })

  it('keeps a failed save and ignores an older save after cancel and reopen', async () => {
    let release: ((value: { ok: boolean; message: string }) => void) | undefined
    window.savePersonProfileDraft = vi.fn(
      () =>
        new Promise<{ ok: boolean; message: string }>((resolve) => {
          release = resolve
        }),
    )
    window.prksBindPersonProfileDraft = vi.fn()
    const pane = owner()
    pane.ui.personDetailEditing = true
    const el = host()
    window.closePersonProfileEdit = async () => {
      pane.ui.personEditSession += 1
      pane.ui.personDetailEditing = false
      pane.ui.personProfileDraft = null
    }
    presentPersonDetail({ owner: pane, host: el, person: ada, editing: true, generation: 1 })
    await flushView()
    const first = el.querySelector<HTMLInputElement>('#pd-first-name')
    if (!first) throw new Error('editor missing')
    first.value = 'Augusta'
    first.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    el.querySelector<HTMLButtonElement>('#pd-save-btn')?.click()
    await flushView()
    expect(el.querySelector('#pd-save-btn')?.textContent).toContain('Saving…')

    el.querySelector<HTMLButtonElement>('[data-prks-person-cancel]')?.click()
    presentPersonDetail({ owner: pane, host: el, person: ada, editing: false, generation: 2 })
    await nextTick()
    pane.ui.personDetailEditing = true
    presentPersonDetail({ owner: pane, host: el, person: ada, editing: true, generation: 3 })
    await flushView()
    const reopened = el.querySelector<HTMLInputElement>('#pd-first-name')
    expect(reopened?.value).toBe('Ada')
    if (!reopened) return
    reopened.value = 'Later'
    reopened.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    release?.({ ok: true, message: '' })
    await flushView()
    expect(el.querySelector<HTMLInputElement>('#pd-first-name')?.value).toBe('Later')
    expect(el.querySelector('[data-prks-role="person-save-status"]')).toBeNull()
    expect(el.querySelector('.person-panel-edit')).not.toBeNull()
  })

  it('does not let a save for person A settle person B', async () => {
    let release: ((value: { ok: boolean; message: string }) => void) | undefined
    window.savePersonProfileDraft = vi.fn(
      () =>
        new Promise<{ ok: boolean; message: string }>((resolve) => {
          release = resolve
        }),
    )
    window.prksBindPersonProfileDraft = vi.fn()
    const pane = owner()
    pane.ui.personDetailEditing = true
    const el = host()
    presentPersonDetail({ owner: pane, host: el, person: ada, editing: true, generation: 1 })
    await flushView()
    const first = el.querySelector<HTMLInputElement>('#pd-first-name')
    if (!first) throw new Error('editor missing')
    first.value = 'Augusta'
    first.dispatchEvent(new Event('input', { bubbles: true }))
    el.querySelector<HTMLButtonElement>('#pd-save-btn')?.click()
    await flushView()
    presentPersonDetail({
      owner: pane,
      host: el,
      person: grace,
      personId: 'P2',
      editing: true,
      generation: 2,
    })
    await flushView()
    expect(el.querySelector<HTMLInputElement>('#pd-first-name')?.value).toBe('Grace')
    release?.({ ok: false, message: 'Could not save this profile.' })
    await flushView()
    expect(el.textContent).not.toContain('Could not save this profile.')
    expect(el.querySelector('[data-person-edit-id]')?.getAttribute('data-person-edit-id')).toBe('P2')
  })

  it('jumps to linked files and filters roles without leaking across profiles', async () => {
    const pane = owner()
    const el = host()
    const works = [
      { id: 'W1', title: 'Field notes', role_type: 'Author', order_index: '0' },
      { id: 'W1', title: 'Field notes', role_type: 'Editor', order_index: '1' },
      { id: 'W2', title: 'Maps', role_type: 'Author', order_index: '0', year: '2020' },
      { id: 'W3', title: 'Große Straße', role_type: 'Author', order_index: '0' },
    ]
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works }, generation: 1 })
    await flushView()
    el.querySelector<HTMLButtonElement>('.person-files-jump')!.click()
    expect(document.activeElement).toBe(el.querySelector('#person-profile-works-heading'))
    const input = el.querySelector<HTMLInputElement>('.person-files-filter input')!
    const search = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flushView()
    }
    const total = String(el.querySelectorAll('[data-work-id]').length)
    const card = (id: string) => el.querySelector(`[data-work-id="${id}"]`)
    const open = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await search('notes')
    expect(el.querySelectorAll('[data-file-match]')).toHaveLength(2)
    expect(el.querySelector('.person-profile__works-count')?.textContent).toBe(total)
    expect(el.querySelector('.person-profile__works .prks-scope-line')?.textContent).toMatch(new RegExp('2\\D+' + total))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(open).not.toHaveBeenCalled()
    await search(' EDITOR ')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(open).toHaveBeenCalledOnce()
    await search('GROSSE  strasse')
    expect(el.querySelector('[data-file-match] [data-work-id]')).toBe(card('W3'))
    await search('2020')
    expect(el.querySelector('[data-file-match] [data-work-id]')).toBe(card('W2'))
    await search('missing')
    expect(el.textContent).toContain('No files match')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushView()
    expect(String(el.querySelectorAll('[data-work-id]').length)).toBe(total)
    await search('notes')
    presentPersonDetail({ owner: pane, host: el, person: { ...grace, works }, generation: 2 })
    await flushView()
    expect(el.querySelector<HTMLInputElement>('.person-files-filter input')?.value).toBe('')
  })

  it('keeps an active linked file search when a refresh removes every file', async () => {
    const pane = owner()
    const el = host()
    const works = [
      { id: 'W1', title: 'Field notes', role_type: 'Author', order_index: '0' },
      { id: 'W2', title: 'Maps', role_type: 'Author', order_index: '0' },
      { id: 'W3', title: 'Letters', role_type: 'Author', order_index: '0' },
    ]
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works }, generation: 1 })
    await flushView()
    const input = el.querySelector<HTMLInputElement>('.person-files-filter input')!
    input.value = 'map'
    input.dispatchEvent(new Event('input'))
    await flushView()
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works: [] }, generation: 2 })
    await flushView()
    expect(el.querySelector('.person-files-filter input')).toBe(input)
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works: [works[2]!] }, generation: 3 })
    await flushView()
    expect(el.querySelector('.person-profile__works .prks-scope-line')?.textContent).toMatch(/0\D+1/)
    el.querySelector<HTMLButtonElement>('.person-files-filter button')!.click()
    await flushView()
    expect(el.querySelector('[data-work-id="W3"]')).not.toBeNull()
    expect(document.activeElement).toBe(input)
    input.value = 'map'
    input.dispatchEvent(new Event('input'))
    input.blur()
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works: [] }, generation: 4 })
    await flushView()
    el.querySelector<HTMLButtonElement>('.person-files-filter button')!.click()
    await flushView()
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    input.blur()
    await flushView()
    expect(el.querySelector('.person-files-filter')).toBeNull()
  })

  it('keeps the linked file search and its focus when a refresh leaves too few files to show it', async () => {
    const pane = owner()
    const el = host()
    const works = [
      { id: 'W1', title: 'Field notes', role_type: 'Author', order_index: '0' },
      { id: 'W2', title: 'Maps', role_type: 'Author', order_index: '0' },
      { id: 'W3', title: 'Letters', role_type: 'Author', order_index: '0' },
    ]
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works }, generation: 1 })
    await flushView()
    const input = el.querySelector<HTMLInputElement>('.person-files-filter input')!
    input.focus()
    input.value = 'maps'
    input.dispatchEvent(new Event('input'))
    await flushView()
    presentPersonDetail({ owner: pane, host: el, person: { ...ada, works: works.slice(0, 2) }, generation: 2 })
    await flushView()
    expect(el.querySelector('.person-files-filter input')).toBe(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushView()
    expect(el.querySelector('.person-files-filter input')).toBe(input)
    expect(document.activeElement).toBe(input)
    const result = el.querySelector<HTMLElement>('[data-work-id] a, [data-work-id] button')!
    result.focus()
    await flushView()
    expect(el.querySelector('.person-files-filter input')).toBe(input)
    result.blur()
    await flushView()
    expect(el.querySelector('.person-files-filter')).toBeNull()
  })

  it('keeps linked work navigation open beside the profile editor', async () => {
    window.prksBindPersonProfileDraft = vi.fn()
    const pane = owner()
    pane.ui.personDetailEditing = true
    const el = host()
    presentPersonDetail({
      owner: pane,
      host: el,
      person: {
        ...ada,
        works: [
          {
            id: 'W1',
            title: 'Notes',
            role_type: 'Author',
            order_index: '0',
            file_path: '/api/assets/AS-notes-pdf/content',
            status: 'read',
            year: '1843',
            file_size_bytes: 1200,
          },
          { id: 'W2', title: 'Talk', role_type: 'Author', order_index: '1', source_kind: 'audio', duration_ms: 300_000, file_size_bytes: 1200 },
          { id: 'W3', title: 'Atlas', role_type: 'Author', order_index: '2', source_kind: 'pictures', picture_count: 12, file_size_bytes: 1200 },
          { id: 'W4', title: 'Letters', role_type: 'Author', order_index: '3', copy_kind: 'paper' },
        ],
      },
      editing: true,
      generation: 1,
    })
    await flushView()
    expect(el.querySelector('.person-panel-edit')).not.toBeNull()
    expect(el.querySelectorAll('[data-prks-route^="#/works/"]').length).toBeGreaterThan(0)
    expect(el.querySelector('#prks-person-delete-btn')).toBeNull()
    expect(el.querySelector('.person-profile__card-unlink')).toBeNull()
    const linked = el.querySelector('[data-prks-route="#/works/W1"]')
    expect(linked).not.toBeNull()
    expect(linked?.getAttribute('data-work-id')).toBe('W1')
    expect(linked?.querySelector('.card-title')?.textContent).toBe('Notes')
    expect(linked?.querySelector('.status-badge')?.textContent).toBe('read')
    expect(linked?.querySelector('.work-card__format')?.textContent).toContain('KB')
    expect(el.querySelector('[data-prks-route="#/works/W2"] .work-card__format')?.textContent).toContain('5 min')
    expect(el.querySelector('[data-prks-route="#/works/W3"] .work-card__format')?.textContent).toContain('12')
    expect(el.querySelector('[data-prks-route="#/works/W4"] .work-card__format')?.textContent).toContain('On paper')
  })

  it('names the file and role on each unlinkable relationship', async () => {
    window.prksBindPersonProfileDraft = vi.fn()
    const pane = owner()
    pane.ui.personDetailEditing = true
    const el = host()
    presentPersonDetail({
      owner: pane,
      host: el,
      person: {
        ...ada,
        works: [
          { id: 'W1', title: 'Notes', role_type: 'Author', order_index: '0', subtitle: 'Author' },
          { id: 'W1', title: 'Notes', role_type: 'Editor', order_index: '1', subtitle: 'Editor' },
        ],
      },
      editing: true,
      worksEditing: true,
      generation: 1,
    })
    await flushView()
    expect(el.querySelector('[aria-label="Unlink Notes (Author)"]')).not.toBeNull()
    expect(el.querySelector('[aria-label="Unlink Notes (Editor)"]')).not.toBeNull()
    const subtitles = Array.from(el.querySelectorAll('.work-card__context')).map((node) => node.textContent)
    expect(subtitles).toEqual(['Author', 'Editor'])
    expect(el.querySelectorAll('[data-prks-route^="#/works/"]').length).toBe(2)
  })

  it('keeps the index host across a retained refresh and unmounts a failed one', async () => {
    const cleanups = new Set<() => void>()
    const pane: {
      tabId: string
      isCurrent: () => boolean
      registerCleanup: (fn: () => void) => () => void
      [PEOPLE_RETAIN_SURFACE_KEY]?: boolean
    } = {
      tabId: 'coord',
      isCurrent: () => true,
      registerCleanup(fn) {
        cleanups.add(fn)
        return () => {
          cleanups.delete(fn)
        }
      },
    }
    const contentDiv = document.createElement('div')
    document.body.appendChild(contentDiv)
    const routeHost = document.createElement('div')
    routeHost.setAttribute('data-prks-vue-route-host', 'true')
    contentDiv.appendChild(routeHost)
    presentPeopleIndex({ owner: pane, host: routeHost, items: [ada], generation: 1 })
    expect(routeHost.querySelector('[data-prks-people-index-view]')).not.toBeNull()

    pane[PEOPLE_RETAIN_SURFACE_KEY] = true
    const drained = Array.from(cleanups)
    cleanups.clear()
    drained.forEach((fn) => fn())
    pane[PEOPLE_RETAIN_SURFACE_KEY] = false
    expect(cleanups.size).toBe(1)
    expect(routeHost.textContent).toContain('Ada Lovelace')

    presentPeopleIndex({
      owner: pane,
      host: routeHost,
      items: [{ ...ada, first_name: 'Augusta' }],
      generation: 2,
    })
    await nextTick()
    expect(routeHost.textContent).toContain('Augusta Lovelace')

    pane[PEOPLE_RETAIN_SURFACE_KEY] = true
    const failed = Array.from(cleanups)
    cleanups.clear()
    failed.forEach((fn) => fn())
    pane[PEOPLE_RETAIN_SURFACE_KEY] = false
    dismissRouteSurface(pane)
    expect(routeHost.querySelector('[data-prks-people-index-view]')).toBeNull()
    expect(readRouteSurface(pane)?.mounted).toBe(false)
    contentDiv.innerHTML = '<p><button type="button" id="prks-route-retry">Retry</button></p>'
    expect(contentDiv.querySelector('#prks-route-retry')).not.toBeNull()
    expect(document.body.querySelector('[data-prks-people-index-view]')).toBeNull()
  })

  it('unmounts one owner without affecting the other', () => {
    const a = owner('a')
    const b = owner('b')
    const aHost = host()
    const bHost = host()
    presentPeopleIndex({ owner: a, host: aHost, items: [ada], generation: 1 })
    presentPersonDetail({ owner: b, host: bHost, person: grace, personId: 'P2', generation: 1 })
    dismissRouteSurface(a)
    expect(aHost.querySelector('[data-prks-people-index-view]')).toBeNull()
    expect(bHost.textContent).toContain('Grace Hopper')
  })
})
