import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import routeSource from '../../../frontend/js/route-model.js?raw'
import navSource from '../../../frontend/js/navigation.js?raw'
import AppChrome from './AppChrome.vue'
import * as projectRecords from '../features/projects/records'
import { PEOPLE_ROLES } from '../domain/people-roles'
import { isRecognizedRoute, parseRoute } from '../routing/route-model'
import { activeNavHref, emptyShellChrome } from './chrome'
import { resetSettingsNavigationForTests, settingsActiveCategory, settingsSignOutRequested } from '../features/settings/navigation'

/** Classic navigation globals that only this test calls; Vue reads none of them. */
const classicWindow = window as Window & {
  prksSyncSidebarActive?: (route: import('./chrome').ShellChromeRoute | null) => void
  prksSyncNavDisclosures?: (route?: import('./chrome').ShellChromeRoute | null) => void
  prksNoteShellChrome?: (patch: Partial<import('./chrome').ShellChromeSnapshot>) => void
}

function installNavigation(): void {
  const loadRoute = new Function(`${routeSource}\nreturn prksRouteModel;`) as () => unknown
  ;(window as Window & { prksRouteModel?: unknown }).prksRouteModel = loadRoute()
  const loadNav = new Function(navSource) as () => void
  loadNav()
}

function hosts(): void {
  document.body.innerHTML = `
    <div id="app-container">
      <nav id="sidebar"></nav>
      <main id="main-content">
        <div class="top-ribbon" id="prks-top-ribbon"></div>
      </main>
    </div>`
}

function clearPrefs(): void {
  for (const key of ['prks.nav.peopleExpanded', 'prks.nav.progressExpanded']) {
    localStorage.removeItem(key)
  }
}

describe('app chrome presentation', () => {
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    installNavigation()
    clearPrefs()
    delete window.__prksShellChrome
    document.body.className = ''
    hosts()
    window.prksIcon = (name) => `<i data-lucide="${name}"></i>`
    window.prksRefreshIcons = () => {}
    window.prksProgressStatusIconHtml = (status) => `<i data-lucide="${status}"></i>`
    window.prksRoleTypeIconHtml = (role) => `<i data-lucide="${role}"></i>`
    window.prksNavAttentionBadgeHtml = ({ count, ariaLabel }) =>
      `<span class="prks-nav-attention" aria-label="${ariaLabel ?? ''}">${count}</span>`
    window.openModal = () => {}
    window.prksOpenCommandPalette = () => {}
    window.prksToggleSidebarDrawer = (forceOpen) => {
      if (forceOpen === true) document.body.classList.add('prks-sidebar-open')
      else if (forceOpen === false) document.body.classList.remove('prks-sidebar-open')
      else document.body.classList.toggle('prks-sidebar-open')
      classicWindow.prksNoteShellChrome?.({ sidebarOpen: document.body.classList.contains('prks-sidebar-open') })
    }
    window.prksToggleRightPanelOverlay = (forceOpen) => {
      const open = forceOpen === undefined ? !document.body.classList.contains('prks-right-panel-open') : !!forceOpen
      document.body.classList.toggle('prks-right-panel-open', open)
      classicWindow.prksNoteShellChrome?.({ detailsOpen: open })
    }
    wrapper = mount(AppChrome, { attachTo: document.body })
  })

  beforeAll(() => {
    // jsdom has no IntersectionObserver; Floating UI's autoUpdate needs one.
    globalThis.IntersectionObserver ??= class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
    } as unknown as typeof IntersectionObserver
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    document.body.innerHTML = ''
    clearPrefs()
    delete window.__prksShellChrome
    delete window.prksVueApplyShellChrome
  })

  function publish(hash: string): void {
    classicWindow.prksSyncSidebarActive?.(window.prksParseRoute?.(hash) ?? null)
  }

  function currentLinks(): HTMLAnchorElement[] {
    return Array.from(document.querySelectorAll<HTMLAnchorElement>('#sidebar .nav-link[aria-current="page"]'))
  }

  async function click(selector: string): Promise<void> {
    const el = document.querySelector(selector)
    if (!(el instanceof HTMLElement)) throw new Error('missing ' + selector)
    el.click()
    await nextTick()
  }

  async function remountWithScope(
    authMode: string | null,
    signOut = async () => undefined,
    trusted: boolean | null = true,
  ): Promise<void> {
    wrapper?.unmount()
    hosts()
    const scope = { resolve: async () => ({}), authMode: () => authMode, signOut, trustedDevice: async () => trusted }
    ;(window as Window & { prksBrowserScope?: unknown }).prksBrowserScope = scope
    onTestFinished(() => {
      delete (window as Window & { prksBrowserScope?: unknown }).prksBrowserScope
    })
    wrapper = mount(AppChrome, { attachTo: document.body })
    await flushPromises()
  }

  async function chooseAccountItem(name: string): Promise<void> {
    await pointerOpen('prks-account-btn')
    const item = Array.from(document.querySelectorAll<HTMLElement>('#prks-account-menu [role="menuitem"]'))
      .find((entry) => entry.textContent?.trim() === name)
    if (!item) throw new Error('missing menu item ' + name)
    item.click()
    await settle()
    await flushPromises()
  }

  it('shows the account menu only for a password sign-in', async () => {
    expect(document.querySelector('#prks-account-btn')).toBeNull()
    await remountWithScope('loopback-owner')
    expect(document.querySelector('#prks-account-btn')).toBeNull()
    await remountWithScope('session')
    expect(document.querySelector('#prks-account-btn')?.getAttribute('aria-label')).toBe('Account')
    expect(document.querySelector('#prks-sign-out-btn')).toBeNull()
  })

  it('names the signed-in user and opens the account settings', async () => {
    onTestFinished(resetSettingsNavigationForTests)
    const opened: string[] = []
    window.openModal = (id: string) => { opened.push(id) }
    vi.stubGlobal('fetch', async () => Response.json({ auth_mode: 'session', user: { id: 'U-1', display_name: 'Ada Reader' } }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    await remountWithScope('session')
    await pointerOpen('prks-account-btn')
    await flushPromises()
    expect(document.querySelector('#prks-account-menu')?.textContent).toContain('Signed in as Ada Reader')
    await pressOn(document.querySelector('#prks-account-menu'), 'Escape')
    await chooseAccountItem('Account settings')
    expect(opened).toEqual(['settings-modal'])
    expect(settingsActiveCategory.value).toBe('account')
    expect(settingsSignOutRequested.value).toBe(false)
  })

  it('shows the account menu once an offline start learns the sign-in mode', async () => {
    let mode: string | null = null
    const listeners: ((event: { type?: string }) => void)[] = []
    wrapper?.unmount()
    hosts()
    ;(window as Window & { prksBrowserScope?: unknown }).prksBrowserScope = {
      resolve: async () => ({}),
      authMode: () => mode,
      signOut: async () => undefined,
      subscribe: (listener: (event: { type?: string }) => void) => {
        listeners.push(listener)
        return () => listeners.splice(listeners.indexOf(listener), 1)
      },
    }
    onTestFinished(() => {
      delete (window as Window & { prksBrowserScope?: unknown }).prksBrowserScope
    })
    wrapper = mount(AppChrome, { attachTo: document.body })
    await flushPromises()
    expect(document.querySelector('#prks-account-btn')).toBeNull()
    mode = 'session'
    for (const listener of listeners) listener({ type: 'auth-mode' })
    await flushPromises()
    expect(document.querySelector('#prks-account-btn')).not.toBeNull()
  })

  it('signs out through the browser scope and reports a failure', async () => {
    let calls = 0
    await remountWithScope('session', async () => {
      calls += 1
      throw new Error('sign_out_failed')
    })
    await chooseAccountItem('Sign out')
    expect(calls).toBe(1)
    expect(document.querySelector('#sidebar [role="alert"]')?.textContent).toBe('PRKS could not sign you out. Try again.')
  })

  it('links every sidebar destination to a page of the app', () => {
    const hrefs = Array.from(document.querySelectorAll('#sidebar a[href^="#/"]'), link => link.getAttribute('href') ?? '')
    expect(hrefs).toEqual(expect.arrayContaining(['#/folders', '#/concepts', '#/arguments', '#/positions', '#/graph']))
    expect(hrefs.filter(href => !isRecognizedRoute(parseRoute(href)))).toEqual([])
  })

  it('opens Settings on Account to sign out of a shared device', async () => {
    onTestFinished(resetSettingsNavigationForTests)
    const opened: string[] = []
    window.openModal = (id: string) => { opened.push(id) }
    let calls = 0
    await remountWithScope('session', async () => { calls += 1 }, false)
    await chooseAccountItem('Sign out')
    expect(calls).toBe(0)
    expect(opened).toEqual(['settings-modal'])
    expect(settingsActiveCategory.value).toBe('account')
    expect(settingsSignOutRequested.value).toBe(true)
  })

  it('groups the sidebar as Now, Research and Library, and the rail keeps its order', () => {
    const groups: Record<string, string[]> = {}
    let group = ''
    for (const item of document.querySelectorAll<HTMLElement>('#sidebar .nav-menu > li')) {
      if (item.classList.contains('nav-section')) group = item.textContent ?? ''
      else (groups[group] ??= []).push(item.querySelector('.nav-link__label')?.textContent ?? '')
    }
    expect(groups).toEqual({
      Now: ['Recent', 'Progress', 'Files for Processing'],
      Research: ['Projects', 'Concepts', 'Positions', 'Arguments & Stances', 'Graph'],
      Library: ['Folders', 'Notes', 'People', 'Playlists', 'Tags', 'Publishers', 'File Types', 'Saved Views'],
    })
    const order = Object.values(groups).flat()
    const rail = Array.from(document.querySelectorAll('.prks-quick-nav > a'), (link) => link.textContent?.trim() ?? '')
    expect(rail.length).toBeGreaterThan(5)
    expect(rail).toEqual(order.filter((name) => rail.includes(name)))
  })

  it('lists every people role below People, in the order of the domain registry', () => {
    const hrefs = [...document.querySelectorAll('#prks-nav-people-children a')].map((link) => link.getAttribute('href'))
    expect(hrefs).toEqual([...PEOPLE_ROLES.map((role) => `#/people/role/${role}`), '#/people/groups'])
  })

  it('marks one sidebar destination from the published Main route', async () => {
    publish('#/folders/F-1')
    await nextTick()
    expect(currentLinks().map((link) => link.getAttribute('href'))).toEqual(['#/folders'])

    publish('#/recent')
    await nextTick()
    expect(currentLinks().map((link) => link.getAttribute('href'))).toEqual(['#/recent'])

    publish('#/search?q=x')
    await nextTick()
    expect(currentLinks()).toHaveLength(0)

    publish('#/people/role/Author')
    await nextTick()
    expect(currentLinks().map((link) => link.getAttribute('href'))).toEqual(['#/people/role/Author'])
    expect(document.querySelector('#sidebar a[href="#/people"]')?.getAttribute('aria-current')).toBeNull()
    expect(document.getElementById('prks-nav-people-children')?.hasAttribute('hidden')).toBe(false)

    publish('#/progress?status=Paused')
    await nextTick()
    const paused = document.querySelector('#sidebar a[data-status="Paused"]')
    expect(paused?.getAttribute('aria-current')).toBe('page')
    expect(currentLinks()).toHaveLength(1)
  })

  it('keeps an explicit disclosure choice across route publishes', async () => {
    publish('#/people/role/Reviewer')
    await nextTick()
    const people = document.querySelector('[data-nav-disclosure="people"]')
    const list = document.getElementById('prks-nav-people-children')
    expect(people?.classList.contains('nav-disclosure--open')).toBe(true)
    expect(list?.hasAttribute('hidden')).toBe(false)

    await click('[data-nav-disclosure-toggle="people"]')
    expect(localStorage.getItem('prks.nav.peopleExpanded')).toBe('0')
    expect(people?.classList.contains('nav-disclosure--open')).toBe(false)
    expect(list?.hasAttribute('hidden')).toBe(true)
    expect(people?.classList.contains('nav-disclosure--contains-current')).toBe(true)

    publish('#/people/P-1')
    await nextTick()
    expect(people?.classList.contains('nav-disclosure--open')).toBe(false)
    expect(people?.classList.contains('nav-disclosure--contains-current')).toBe(true)
    expect(document.querySelector('#sidebar a[href="#/people"]')?.getAttribute('aria-current')).toBe('page')

    window.prksWriteNavExpandedPref?.('prks.nav.peopleExpanded', true)
    classicWindow.prksSyncNavDisclosures?.()
    await nextTick()
    publish('#/folders')
    await nextTick()
    expect(people?.classList.contains('nav-disclosure--open')).toBe(true)
    expect(people?.classList.contains('nav-disclosure--contains-current')).toBe(false)
  })

  it.each(['people', 'progress'])('opens and remembers its own list for %s', async (name) => {
    publish('#/folders')
    await nextTick()
    const toggle = document.querySelector(`[data-nav-disclosure-toggle="${name}"]`)!
    const list = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(toggle.closest('[data-nav-disclosure]')!.contains(list)).toBe(true)
    expect(list.querySelectorAll('a').length).toBeGreaterThan(1)
    const before = list.hidden
    await click(`[data-nav-disclosure-toggle="${name}"]`)
    expect(list.hidden).toBe(!before)
    expect(toggle.getAttribute('aria-expanded')).toBe(String(before))
    expect(localStorage.getItem(`prks.nav.${name}Expanded`)).toBe(before ? '1' : '0')
    await click(`[data-nav-disclosure-toggle="${name}"]`)
    expect(list.hidden).toBe(before)
  })

  it('opens the tiled rail from a full-row disclosure without toggling it shut', async () => {
    document.getElementById('app-container')?.classList.add('app-container--tiled')
    localStorage.setItem('prks.nav.progressExpanded', '1')
    classicWindow.prksSyncNavDisclosures?.()
    await nextTick()
    const family = document.querySelector('[data-nav-disclosure="progress"]')
    const list = document.getElementById('prks-nav-progress-children')
    expect(family?.classList.contains('nav-disclosure--open')).toBe(true)
    expect(list?.hasAttribute('hidden')).toBe(false)

    let opens = 0
    window.prksToggleSidebarDrawer = (forceOpen) => {
      if (forceOpen === true) opens += 1
      document.body.classList.add('prks-sidebar-open')
    }
    await click('[data-nav-disclosure-toggle="progress"]')
    expect(opens).toBe(1)
    expect(document.body.classList.contains('prks-sidebar-open')).toBe(true)
    expect(localStorage.getItem('prks.nav.progressExpanded')).toBe('1')
    expect(document.querySelector('[data-nav-disclosure-toggle="progress"]')?.getAttribute('aria-expanded')).toBe('true')
    expect(list?.hasAttribute('hidden')).toBe(false)

    const progress = document.querySelector('[data-nav-disclosure-toggle="progress"]')
    expect(progress?.classList.contains('nav-disclosure__toggle--full')).toBe(true)
    expect(progress?.getAttribute('aria-controls')).toBe('prks-nav-progress-children')
    expect(progress?.textContent).toContain('Progress')
  })

  async function settle(): Promise<void> {
    for (let i = 0; i < 2; i += 1) {
      await nextTick()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  function createMenu(): HTMLElement | null {
    return document.getElementById('prks-create-menu')
  }

  async function pressOn(target: Element | null, key: string): Promise<KeyboardEvent> {
    if (!(target instanceof HTMLElement)) throw new Error('missing key target')
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    target.dispatchEvent(event)
    await settle()
    return event
  }

  async function pointerOpen(id = 'prks-ribbon-new-more'): Promise<HTMLButtonElement> {
    const chevron = document.getElementById(id) as HTMLButtonElement
    chevron.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
    chevron.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await settle()
    return chevron
  }

  it('switches between the full desktop tree and compact destinations', async () => {
    await click('.ribbon-rail-toggle')
    expect(document.querySelector('.prks-quick-nav--compact a[href="#/graph"]')).not.toBeNull()
    expect(document.querySelector('.ribbon-rail-toggle')?.getAttribute('aria-expanded')).toBe('false')
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    await click('.prks-quick-nav--compact button[aria-controls="sidebar"]')
    expect(document.querySelector('.prks-quick-nav--compact')).toBeNull()
    expect(document.activeElement).toBe(document.querySelector('.ribbon-rail-toggle'))
  })

  it('does not redirect a pane that navigated while project creation was pending', async () => {
    const owner = { generation: 8 }
    const navigate = vi.fn()
    let finish!: (value: { entity_id: string }) => void
    const result = new Promise<{ entity_id: string }>((resolve) => { finish = resolve })
    const write = vi.spyOn(projectRecords, 'projectWrite').mockReturnValue(result)
    vi.stubGlobal('prksGetFocusedTabContext', () => owner)
    vi.stubGlobal('prksPromptTextDialog', async () => 'Another project')
    vi.stubGlobal('prksNavigate', navigate)
    onTestFinished(() => { write.mockRestore(); vi.unstubAllGlobals() })
    await click('button.ribbon-shortcut')
    expect(write).toHaveBeenCalledOnce()
    owner.generation++
    finish({ entity_id: 'RP-3' })
    await flushPromises()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('runs create actions from the ribbon and restores focus when the menu closes', async () => {
    const modals: string[] = []
    let focusAtOpen: Element | null = null
    let returnFocus: HTMLElement | null | undefined
    window.openModal = (id, options) => {
      modals.push(id)
      focusAtOpen = document.activeElement
      returnFocus = options?.returnFocus
    }
    await click('#prks-ribbon-new-file')
    expect(modals).toEqual(['work-modal'])
    expect(returnFocus).toBe(document.getElementById('prks-ribbon-new-file'))

    const chevron = document.getElementById('prks-ribbon-new-more') as HTMLButtonElement
    expect(chevron.getAttribute('aria-haspopup')).toBe('menu')
    chevron.focus()
    await pressOn(chevron, 'ArrowDown')
    const menu = createMenu()
    expect(menu?.getAttribute('role')).toBe('menu')
    expect(menu?.querySelectorAll('[role="menuitem"]')).toHaveLength(12)
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(chevron.getAttribute('aria-controls')).toBe('prks-create-menu')
    expect(menu?.getAttribute('aria-labelledby')).toBe('prks-ribbon-new-more')
    expect(document.getElementById('prks-top-ribbon')?.contains(menu)).toBe(false)
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-file')

    await pressOn(document.activeElement, 'ArrowUp')
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('import')
    await pressOn(document.activeElement, 'ArrowDown')
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-file')
    await pressOn(document.activeElement, 'ArrowDown')
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-book')
    await pressOn(document.activeElement, 'ArrowDown')
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-note')
    await pressOn(document.activeElement, 'ArrowDown')
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-folder')
    await pressOn(document.activeElement, 'Enter')
    expect(modals).toEqual(['work-modal', 'folder-modal'])
    expect(focusAtOpen).toBe(chevron)
    expect(createMenu()).toBeNull()
    expect(chevron.getAttribute('aria-expanded')).toBe('false')

    await pointerOpen()
    expect(createMenu()).not.toBeNull()
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-file')
    await pressOn(document.activeElement, 'Escape')
    expect(createMenu()).toBeNull()
    expect(document.activeElement).toBe(chevron)

    await pointerOpen()
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    await settle()
    expect(createMenu()).toBeNull()
    expect(modals).toEqual(['work-modal', 'folder-modal'])
  })

  it.each([
    ['new-folder', 'folder-modal'],
    ['new-playlist', 'playlist-modal'],
    ['new-person', 'person-modal'],
    ['new-group', 'group-modal'],
  ])('opens the form of %s from the create menu', async (id, modal) => {
    const open = vi.fn()
    window.openModal = open
    await pressOn(document.getElementById('prks-ribbon-new-more')!, 'ArrowDown')
    await pressOn(document.querySelector(`[data-create-id="${id}"]`), 'Enter')
    expect(open.mock.calls).toEqual([[modal]])
  })

  it.each([
    ['new-concept', '#/concepts/N-1'],
    ['new-position', '#/positions/N-1'],
    ['new-argument', '#/arguments/N-1'],
    ['new-project', '#/projects/N-1'],
  ])('creates the record of %s in front of an open Work', async (id, hash) => {
    const page = { generation: 1, lastResolvedRoute: { name: 'work' } }
    const navigate = vi.fn()
    const asked: (string | undefined)[] = []
    const write = vi.spyOn(projectRecords, 'projectWrite').mockResolvedValue({ entity_id: 'N-1' })
    vi.stubGlobal('prksGetFocusedTabContext', () => page)
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('prksPromptTextDialog', async (options: { requiredField?: string }) => {
      asked.push(options.requiredField)
      return 'Alienation'
    })
    vi.stubGlobal('prksCreateConceptFlow', async (_name: undefined, owner: { open: (hash: string) => void }) => owner.open(hash))
    vi.stubGlobal('createPosition', async () => ({ id: 'N-1' }))
    vi.stubGlobal('createArgument', async () => ({ id: 'N-1' }))
    onTestFinished(() => { write.mockRestore(); vi.unstubAllGlobals() })
    const choose = async () => {
      await pressOn(document.getElementById('prks-ribbon-new-more')!, 'ArrowDown')
      await pressOn(document.querySelector(`[data-create-id="${id}"]`), 'Enter')
      await flushPromises()
    }
    await choose()
    expect(navigate.mock.calls).toEqual([[hash, { target: 'new-tab', activate: true }]])
    page.lastResolvedRoute.name = 'folders'
    await choose()
    expect(navigate.mock.calls[1]).toEqual([hash])
    if (id !== 'new-concept') expect(asked).toEqual(Array(2).fill(id === 'new-project' ? 'Title' : 'Name'))
  })

  it('does not take the place of an open question', async () => {
    const ask = vi.fn()
    vi.stubGlobal('prksIsModalConfirmOpen', () => true)
    vi.stubGlobal('prksPromptTextDialog', ask)
    onTestFinished(() => { vi.unstubAllGlobals() })
    await pressOn(document.getElementById('prks-ribbon-new-more')!, 'ArrowDown')
    await pressOn(document.querySelector('[data-create-id="new-position"]'), 'Enter')
    expect(ask).not.toHaveBeenCalled()
  })

  it('reports the bottom Create button expanded only while it owns the menu', async () => {
    const create = document.querySelector('.prks-quick-nav .quick-new') as HTMLButtonElement
    const chevron = document.getElementById('prks-ribbon-new-more') as HTMLButtonElement
    expect(create.textContent?.trim()).toBe('Create')
    expect(create.getAttribute('aria-expanded')).toBe('false')
    await pointerOpen()
    expect(createMenu()).not.toBeNull()
    expect(create.getAttribute('aria-expanded')).toBe('false')
    expect(create.hasAttribute('aria-controls')).toBe(false)
    await pressOn(document.activeElement, 'Escape')

    create.click()
    await settle()
    expect(createMenu()).not.toBeNull()
    expect(create.getAttribute('aria-expanded')).toBe('true')
    expect(create.getAttribute('aria-controls')).toBe('prks-create-menu')
    expect(chevron.getAttribute('aria-expanded')).toBe('false')
    await pressOn(document.activeElement, 'Escape')
    expect(createMenu()).toBeNull()
    expect(document.activeElement).toBe(create)
    expect(create.getAttribute('aria-expanded')).toBe('false')
  })

  it('moves Tab on from the chevron and Shift+Tab back to it', async () => {
    const modals: string[] = []
    window.openModal = (id) => {
      modals.push(id)
    }
    const chevron = await pointerOpen()
    const next = document.createElement('button')
    document.body.appendChild(next)
    const item = document.activeElement
    expect(item?.getAttribute('data-create-id')).toBe('new-file')

    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    item?.dispatchEvent(tab)
    // The browser's own Tab step starts from the chevron.
    expect(tab.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(chevron)
    next.focus()
    await settle()
    expect(createMenu()).toBeNull()
    expect(document.activeElement).toBe(next)

    await pointerOpen()
    expect(document.activeElement?.getAttribute('data-create-id')).toBe('new-file')
    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    document.activeElement?.dispatchEvent(shiftTab)
    await settle()
    expect(shiftTab.defaultPrevented).toBe(true)
    expect(createMenu()).toBeNull()
    expect(document.activeElement).toBe(chevron)
    expect(chevron.getAttribute('aria-expanded')).toBe('false')
    expect(modals).toEqual([])
  })

  it('leaves keys outside the create menu alone and closes when focus leaves it', async () => {
    const modals: string[] = []
    window.openModal = (id) => {
      modals.push(id)
    }
    const field = document.createElement('input')
    document.body.appendChild(field)
    await pointerOpen()
    expect(createMenu()).not.toBeNull()

    field.focus()
    await settle()
    expect(createMenu()).toBeNull()
    for (const key of ['ArrowDown', 'Enter']) {
      expect((await pressOn(field, key)).defaultPrevented).toBe(false)
    }
    expect(modals).toEqual([])
    expect(document.activeElement).toBe(field)
  })

  it('aligns the create menu with the left edge of the New File group', async () => {
    const group = document.getElementById('prks-ribbon-create') as HTMLElement
    const chevron = document.getElementById('prks-ribbon-new-more') as HTMLElement
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect
    group.getBoundingClientRect = () => rect(300, 10, 140, 32)
    chevron.getBoundingClientRect = () => rect(410, 10, 30, 32)
    // jsdom lays nothing out, so the viewport Floating UI measures is 0 x 0.
    const html = document.documentElement
    Object.defineProperty(html, 'clientWidth', { configurable: true, value: 1024 })
    Object.defineProperty(html, 'clientHeight', { configurable: true, value: 768 })
    onTestFinished(() => {
      delete (html as unknown as Record<string, unknown>).clientWidth
      delete (html as unknown as Record<string, unknown>).clientHeight
    })
    await pointerOpen()
    await settle()
    const wrapper = createMenu()?.parentElement as HTMLElement
    expect(wrapper.style.transform).toBe('translate(300px, 42px)')
  })

  it('drops the create menu when the shell unmounts', async () => {
    const modals: string[] = []
    window.openModal = (id) => {
      modals.push(id)
    }
    await pointerOpen()
    expect(createMenu()).not.toBeNull()
    wrapper!.unmount()
    wrapper = null
    await settle()
    expect(createMenu()).toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(modals).toEqual([])
    expect(window.prksVueApplyShellChrome).toBeUndefined()
  })

  it('keeps the visible text inside the accessible name of every labeled link and button', async () => {
    await nextTick()
    // WCAG 2.5.3: axe needs layout for this rule, so compare text directly.
    const words = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}⌘]+/gu, ' ')
        .trim()
    const visibleText = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || ''
      if (!(node instanceof Element)) return ''
      if (node.getAttribute('aria-hidden') === 'true' || node.classList.contains('prks-sr-only')) return ''
      return Array.from(node.childNodes, visibleText).join(' ')
    }
    const labeled = Array.from(document.querySelectorAll<HTMLElement>('a[aria-label], button[aria-label]'))
    expect(labeled.map((el) => el.id || el.className)).toEqual(
      expect.arrayContaining(['prks-command-palette-launch']),
    )
    const mismatches = labeled
      .filter((el) => !words(el.getAttribute('aria-label') || '').includes(words(visibleText(el))))
      .map((el) => el.id || el.className)
    expect(mismatches).toEqual([])
    const brand = document.querySelector('.sidebar-brand')!
    expect(brand.hasAttribute('aria-label')).toBe(false)
    expect(words(visibleText(brand))).toBe('prks personal research knowledge system')
    expect(brand.querySelector('.prks-sr-only')?.textContent).toBe('Home, Folders')
  })

  it('keeps palette, drawer, connectivity, and attention cues on the classic owners', async () => {
    const scopes: Array<{ scope?: string } | undefined> = []
    window.prksOpenCommandPalette = (options) => {
      scopes.push(options)
    }
    await click('#prks-command-palette-launch')
    expect(scopes).toEqual([{ scope: 'all' }])
    expect(document.getElementById('prks-command-palette-launch')?.getAttribute('data-palette-bound')).toBe('1')
    expect(document.querySelector('[data-palette-shortcut-hint]')?.textContent).toMatch(/Ctrl K|⌘ K/)

    const nav = document.getElementById('prks-mobile-nav-btn')
    expect(nav?.getAttribute('aria-controls')).toBe('sidebar')
    expect(nav?.getAttribute('aria-expanded')).toBe('false')
    await click('#prks-mobile-nav-btn')
    await nextTick()
    expect(document.body.classList.contains('prks-sidebar-open')).toBe(true)
    expect(nav?.getAttribute('aria-expanded')).toBe('true')

    await click('#prks-mobile-details-btn')
    await nextTick()
    expect(document.getElementById('prks-mobile-details-btn')?.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById('prks-mobile-details-btn')?.getAttribute('aria-controls')).toBe('right-panel')

    const indicator = document.getElementById('prks-connectivity-indicator')
    expect(indicator?.hidden).toBe(true)
    classicWindow.prksNoteShellChrome?.({ connectivity: 'offline' })
    await nextTick()
    expect(indicator?.hidden).toBe(false)
    expect(indicator?.textContent).toContain('Offline')
    classicWindow.prksNoteShellChrome?.({ connectivity: 'reconnecting' })
    await nextTick()
    expect(indicator?.textContent).toContain('Reconnecting…')
    expect(indicator?.classList.contains('prks-connectivity-indicator--reconnecting')).toBe(true)
    classicWindow.prksNoteShellChrome?.({ connectivity: 'online' })
    await nextTick()
    expect(indicator?.hidden).toBe(true)

    const asked = vi.fn()
    window.prksOpenSignIn = asked
    classicWindow.prksNoteShellChrome?.({ signedOut: true })
    await nextTick()
    expect(document.querySelector('#prks-signed-out [role="status"]')?.textContent).toBe('Signed out')
    await click('#prks-signed-out button')
    expect(asked).toHaveBeenCalledOnce()
    classicWindow.prksNoteShellChrome?.({ connectivity: 'offline' })
    await nextTick()
    expect(document.getElementById('prks-signed-out')).toBeNull()
    classicWindow.prksNoteShellChrome?.({ connectivity: 'online', signedOut: false })
    await nextTick()
    expect(document.getElementById('prks-signed-out')).toBeNull()

    const notices = () => Array.from(document.querySelectorAll<HTMLElement>('[data-prks-missing-feature]'))
    expect(notices()).toEqual([])
    classicWindow.prksNoteShellChrome?.({ missingFeatures: ['indexeddb', 'service-worker'] })
    await nextTick()
    expect(notices().map((notice) => notice.dataset.prksMissingFeature)).toEqual(['indexeddb', 'service-worker'])
    const [storage, worker] = notices()
    const button = storage.closest('button')
    expect(button?.closest('.prks-feature-notices')?.getAttribute('role')).toBe('status')
    expect(worker.closest('button')).toBe(button)
    expect(storage.querySelector('.prks-feature-notice__label')?.textContent).toBe('Edits cannot be saved')
    expect(storage.querySelector('.prks-sr-only')?.textContent).toContain('You can read your Library')
    expect(worker.querySelector('.prks-feature-notice__label')?.textContent).toBe('Opens online only')
    const workerDetail = 'PRKS could not start its service worker in this browser, so PRKS cannot open while the server is unreachable.'
    expect(worker.querySelector('.prks-sr-only')?.textContent).toBe(workerDetail)
    expect(document.querySelector('.prks-feature-notice__detail')).toBeNull()
    button?.click()
    await flushPromises()
    expect(button?.getAttribute('aria-expanded')).toBe('true')
    const sentences = Array.from(document.querySelectorAll('.prks-feature-notice__detail p')).map((p) => p.textContent)
    expect(sentences).toEqual([storage.querySelector('.prks-sr-only')?.textContent, workerDetail])
    button?.click()
    await flushPromises()
    classicWindow.prksNoteShellChrome?.({ missingFeatures: ['service-worker'] })
    await nextTick()
    expect(notices().map((notice) => notice.dataset.prksMissingFeature)).toEqual(['service-worker'])
    classicWindow.prksNoteShellChrome?.({ missingFeatures: ['secure-context'] })
    await nextTick()
    expect(notices().map((notice) => notice.querySelector('.prks-feature-notice__label')?.textContent)).toEqual(['Address not secure'])
    expect(notices()[0].querySelector('.prks-sr-only')?.textContent).toContain('open http://localhost with the same port')

    const cue = document.getElementById('prks-sync-queue-cue')
    expect(cue?.hidden).toBe(true)
    classicWindow.prksNoteShellChrome?.({ syncQueue: { count: 2, queued: 2, conflicts: 0 } })
    await nextTick()
    expect(cue?.hidden).toBe(false)
    expect(cue?.getAttribute('aria-label')).toBe('2 changes queued')
    expect(cue?.querySelector('.prks-nav-attention')?.textContent).toBe('2')

    const opened: string[] = []
    window.openModal = (id) => {
      opened.push(id)
    }
    const diag = document.createElement('button')
    diag.setAttribute('data-prks-settings-category', 'diagnostics')
    let diagClicks = 0
    diag.addEventListener('click', () => {
      diagClicks += 1
    })
    document.body.appendChild(diag)
    await click('#prks-sync-queue-cue')
    expect(opened).toEqual(['settings-modal'])
    expect(diagClicks).toBe(1)

    classicWindow.prksNoteShellChrome?.({ processingCount: 3 })
    await nextTick()
    const badge = document.querySelector('[data-prks-role="nav-processing-badge"]')
    expect(badge?.textContent).toBe('3')
    expect(badge?.closest('a')?.getAttribute('aria-label')).toBe('Files for Processing, 3 waiting')
    const railBadge = document.querySelector('.prks-quick-nav [data-prks-role="rail-processing-badge"]')
    expect(railBadge?.textContent).toBe('3')
    expect(railBadge?.closest('a')?.getAttribute('aria-label')).toBe('Files for Processing, 3 waiting')

    classicWindow.prksNoteShellChrome?.({ processingCount: 0 })
    await nextTick()
    expect(document.querySelectorAll('[data-prks-role$="processing-badge"]')).toHaveLength(0)
    expect(document.querySelectorAll('a[href="#/processing-files"][aria-label]')).toHaveLength(0)

    const folders = document.querySelector('#sidebar a.nav-link[href="#/folders"]')
    expect(folders?.tagName).toBe('A')
  })
})

describe('activeNavHref', () => {
  it('uses the progress status only when the href misses every link', () => {
    const links = [
      { href: '#/progress?status=Paused', status: 'Paused' },
      { href: '#/folders' },
    ]
    const base = emptyShellChrome()
    expect(activeNavHref(links, { ...base, activeHref: '#/folders' })).toBe('#/folders')
    expect(activeNavHref(links, { ...base, activeHref: '#/progress?status=Other', progressStatus: 'Paused' })).toBe(
      '#/progress?status=Paused',
    )
    expect(activeNavHref(links, { ...base, activeHref: null, progressStatus: 'Paused' })).toBeNull()
  })
})
