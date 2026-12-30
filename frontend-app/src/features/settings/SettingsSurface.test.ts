import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { VueQueryPlugin } from '@tanstack/vue-query'
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18nRuntime } from '../../i18n'
import { createPrksQueryClient } from '../../query/client'
import { resetPerformanceDiagnosticsActivationForTests } from '../performance-diagnostics/activation'
import { SETTINGS_NARROW_MEDIA_QUERY } from './categories'
import {
  activateSettingsCategory,
  openSettingsToLastCategory,
  registerSettingsNavigationBridge,
  resetSettingsNavigationForTests,
  settingsActiveCategory,
  settingsNavOrientation,
  settingsOpenCount,
  syncSettingsNavOrientation,
} from './navigation'
import SettingsSurface from './SettingsSurface.vue'
import SettingsDialogs from './SettingsDialogs.vue'
import { beginOpening, dialogState, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { restoreSession } from './restore-session'

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  document.body.innerHTML = ''
  resetSettingsNavigationForTests()
  resetPerformanceDiagnosticsActivationForTests()
  resetDialogsForTest()
  restoreSession.busy = false
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function installMatchMedia(matches: boolean): { listeners: Array<() => void>; queries: string[] } {
  const listeners: Array<() => void> = []
  const queries: string[] = []
  vi.stubGlobal('matchMedia', (query: string) => {
    queries.push(query)
    return {
      matches,
      media: query,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.push(listener)
      },
      removeEventListener: () => {},
      addListener: (listener: () => void) => {
        listeners.push(listener)
      },
      removeListener: () => {},
      dispatchEvent: () => true,
      onchange: null,
    }
  })
  return { listeners, queries }
}

function mountSurface(): VueWrapper {
  const wrapper = mount(SettingsSurface, {
    attachTo: document.body,
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  return wrapper
}

describe('Settings navigation', () => {
  it('keeps one in-memory category and does not store it', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const focused = vi.fn()
    const page = window as Window & { prksGetFocusedTabContext?: () => unknown }
    page.prksGetFocusedTabContext = focused
    activateSettingsCategory('backup')
    expect(settingsActiveCategory.value).toBe('backup')
    activateSettingsCategory('not-a-category')
    expect(settingsActiveCategory.value).toBe('general')
    expect(setItem).not.toHaveBeenCalled()
    expect(location.hash).toBe('')
    expect(focused).not.toHaveBeenCalled()
    delete page.prksGetFocusedTabContext
  })

  it('corrects aria-orientation synchronously from the shared breakpoint', () => {
    const { queries } = installMatchMedia(false)
    document.body.insertAdjacentHTML('beforeend',
      '<nav id="prks-settings-nav"><div role="tablist" aria-orientation="horizontal"></div></nav>')
    const nav = document.querySelector('#prks-settings-nav [role="tablist"]')!
    syncSettingsNavOrientation()
    expect(queries).toContain(SETTINGS_NARROW_MEDIA_QUERY)
    expect(nav.getAttribute('aria-orientation')).toBe('vertical')
    nav.setAttribute('aria-orientation', 'horizontal')
    openSettingsToLastCategory()
    expect(nav.getAttribute('aria-orientation')).toBe('vertical')
  })

  it('applies an open that came before the surface was ready', () => {
    window.__prksSettingsOpenRequested = true
    registerSettingsNavigationBridge()
    expect(window.__prksSettingsOpenRequested).toBe(false)
    expect(settingsOpenCount.value).toBe(1)
    registerSettingsNavigationBridge()
    expect(settingsOpenCount.value).toBe(1)
    document.body.innerHTML = '<div id="settings-modal"></div>'
    registerSettingsNavigationBridge()
    expect(settingsOpenCount.value).toBe(2)
  })

  it('follows the breakpoint while Settings stays open', async () => {
    const { listeners } = installMatchMedia(false)
    mountSurface()
    expect(settingsNavOrientation.value).toBe('vertical')
    installMatchMedia(true)
    for (const changed of listeners) changed()
    await nextTick()
    expect([...document.querySelectorAll('#prks-settings-nav [role="tablist"]')].map(list => list.getAttribute('aria-orientation'))).toEqual(['horizontal', 'horizontal', 'horizontal'])
  })

  it('asks for diagnostics and the offline cache only on the first Diagnostics activation', () => {
    const load = vi.fn()
    window.prksLoadOfflineCacheStatus = load
    activateSettingsCategory('diagnostics')
    activateSettingsCategory('general')
    activateSettingsCategory('diagnostics')
    expect(load).toHaveBeenCalledTimes(1)
    expect(window.__prksPerformanceDiagnosticsRequested).toBe(true)
  })
})

describe('Settings surface', () => {
  it('focuses the signed-in sessions field after its own delayed query', async () => {
    installMatchMedia(false)
    let finish!: (response: Response) => void
    const sessions = new Promise<Response>((resolve) => { finish = resolve })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/api/session')) return Response.json({ auth_mode: 'session' })
      if (String(url).endsWith('/api/account/sessions')) return sessions
      throw new Error('Unexpected request')
    }))
    mountSurface()
    await nextTick()
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = 'current password'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    const results = Array.from(document.querySelectorAll<HTMLButtonElement>('.prks-settings-results button'))
    results.find((el) => el.textContent?.includes('Signed-in sessions'))!.click()
    await vi.waitFor(() => expect(document.getElementById('prks-account-remove-data')).not.toBeNull())
    expect(document.activeElement?.id).toBe('prks-settings-panel-account')
    const time = '2026-12-01T10:00:00+00:00'
    finish(Response.json({ sessions: [{ id: 'bbbb', created_at: time, last_used_at: time, expires_at: time, current: false }] }))
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prks-account-sessions-current'))
  })

  it('keeps the sessions heading but drops its password result when only this browser is signed in', async () => {
    installMatchMedia(false)
    const time = '2026-12-01T10:00:00+00:00'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/api/session')) return Response.json({ auth_mode: 'session' })
      if (String(url).endsWith('/api/account/sessions')) return Response.json({
        sessions: [{ id: 'aaaa', created_at: time, last_used_at: time, expires_at: time, current: true }],
      })
      throw new Error('Unexpected request')
    }))
    mountSurface()
    await nextTick()
    activateSettingsCategory('account')
    await vi.waitFor(() => expect(document.querySelector('[data-session-current="true"]')).not.toBeNull())
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = 'current password'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(document.querySelector('.prks-settings-results')?.textContent).not.toContain('Signed-in sessions')
    search.value = 'signed-in sessions'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(document.querySelector('.prks-settings-results button')?.textContent).toContain('Signed-in sessions')
  })

  it('finds lazy password fields before the first Account visit', async () => {
    installMatchMedia(false)
    mountSurface()
    await nextTick()
    expect(document.getElementById('prks-account-new')).toBeNull()
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = 'new password'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    const match = document.querySelector<HTMLButtonElement>('.prks-settings-results button')!
    expect(match.textContent).toContain('New password')
    expect(settingsActiveCategory.value).toBe('general')
    match.click()
    await nextTick()
    expect(settingsActiveCategory.value).toBe('account')
  })

  it('finds the passkey and recovery-code sections before the first visit, once each after it', async () => {
    installMatchMedia(false)
    let finish!: (response: Response) => void
    const factors = new Promise<Response>((resolve) => { finish = resolve })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/api/session')) return Response.json({ auth_mode: 'session' })
      if (String(url).endsWith('/api/account/sessions')) return Response.json({ sessions: [] })
      if (String(url).endsWith('/api/account/passkeys')) return factors
      throw new Error('Unexpected request')
    }))
    mountSurface()
    await nextTick()
    expect(document.getElementById('prks-settings-recovery-codes-heading')).toBeNull()
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    const results = async (query: string) => {
      search.value = query
      search.dispatchEvent(new Event('input'))
      await nextTick()
      return Array.from(document.querySelectorAll<HTMLButtonElement>('.prks-settings-results button'))
    }
    expect((await results('new passkey')).map((el) => el.textContent)).toEqual([expect.stringContaining('New passkey name')])
    const found = await results('recovery codes')
    expect(found).toHaveLength(1)
    found[0].click()
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prks-settings-panel-account'))
    finish(Response.json({ passkeys: [], recovery_codes_left: 0, recovery_codes_set: null, step_up_seconds_left: 0 }))
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prks-settings-recovery-codes-heading'))
    for (const query of ['Passkeys', 'Recovery codes', 'New passkey name']) {
      expect(await results(query), query).toHaveLength(1)
    }
  })

  it('focuses a passkey control found by search once the read on return unlocks it', async () => {
    installMatchMedia(false)
    const empty = { passkeys: [], recovery_codes_left: 0, recovery_codes_set: null, step_up_seconds_left: 0 }
    const held: Array<(response: Response) => void> = []
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/api/session')) return Response.json({ auth_mode: 'session' })
      if (String(url).endsWith('/api/account/sessions')) return Response.json({ sessions: [] })
      if (String(url).endsWith('/api/account/passkeys')) {
        reads += 1
        if (reads === 1) return Response.json(empty)
        return new Promise<Response>((resolve) => { held.push(resolve) })
      }
      throw new Error('Unexpected request')
    }))
    mountSurface()
    activateSettingsCategory('account')
    await vi.waitFor(() => expect(document.getElementById('prks-passkey-new-name')).not.toBeNull())
    activateSettingsCategory('general')
    await nextTick()
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = 'new passkey'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    document.querySelector<HTMLButtonElement>('.prks-settings-results button')!.click()
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0))
    await nextTick()
    expect(document.querySelector<HTMLInputElement>('#prks-passkey-new-name')!.disabled).toBe(true)
    expect(document.activeElement?.id).toBe('prks-settings-panel-account')
    for (const resolve of held.splice(0)) resolve(Response.json(empty))
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prks-passkey-new-name'))
  })

  it('offers no passkey result when this instance has no sign-in', async () => {
    installMatchMedia(false)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/api/session')) return Response.json({ auth_mode: 'loopback-owner' })
      throw new Error('Unexpected request')
    }))
    mountSurface()
    await nextTick()
    activateSettingsCategory('account')
    await vi.waitFor(() => expect(document.getElementById('prks-account-loopback')).not.toBeNull())
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = 'passkey'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(document.querySelectorAll('.prks-settings-results button')).toHaveLength(0)
  })

  it.each(['Language', 'Display language', 'English'])('finds %s once and focuses the current language', async (query) => {
    installMatchMedia(true)
    mountSurface()
    activateSettingsCategory('reading')
    await nextTick()
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = query
    search.dispatchEvent(new Event('input'))
    await nextTick()
    const matches = document.querySelectorAll<HTMLButtonElement>('.prks-settings-results button')
    expect(matches).toHaveLength(1)
    expect(matches[0].textContent).toContain('Display language')
    const active = document.querySelector('#prks-settings-language [aria-pressed="true"]')
    matches[0].click()
    await nextTick()
    expect(settingsActiveCategory.value).toBe('general')
    expect(document.activeElement).toBe(active)
    expect(active?.getAttribute('aria-pressed')).toBe('true')
  })

  it.each(['system', 'en-XA'])('follows a language change from %s while the search result stays open', async (initial) => {
    installMatchMedia(true)
    const runtime = i18nRuntime()
    const previous = runtime.preference
    try {
      runtime.setPreference(initial)
      const wrapper = mountSurface()
      await nextTick()
      await wrapper.get('.prks-settings-search input').setValue('English')
      const result = wrapper.get('.prks-settings-results button')
      const english = wrapper.get('#prks-settings-language button[value="en"]')
      await english.trigger('click')
      expect(runtime.preference).toBe('en')
      expect(english.attributes('aria-pressed')).toBe('true')
      await result.trigger('click')
      expect(document.activeElement).toBe(english.element)
      expect(runtime.preference).toBe('en')
    } finally {
      runtime.setPreference(previous)
    }
  })

  it('finds the highlight colors', async () => {
    installMatchMedia(true)
    const wrapper = mountSurface()
    await nextTick()
    await wrapper.get('.prks-settings-search input').setValue('highlight colors')
    expect(wrapper.get('.prks-settings-results button').text()).toContain('Highlight colors')
  })

  it('focuses the theme chosen while the search result stays open without applying it twice', async () => {
    installMatchMedia(true)
    const commit = vi.fn()
    vi.stubGlobal('prksCommitTheme', commit)
    const wrapper = mountSurface()
    await nextTick()
    await wrapper.get('.prks-settings-search input').setValue('Appearance')
    const result = wrapper.get('.prks-settings-results button')
    const dark = wrapper.get('[data-prks-theme="dark"]')
    await dark.trigger('click')
    await result.trigger('click')
    expect(document.activeElement).toBe(dark.element)
    expect(commit).toHaveBeenCalledExactlyOnceWith('dark')
  })

  it.each(['Appearance', 'theme'])('finds %s and focuses the active theme without applying it', async (query) => {
    installMatchMedia(true)
    vi.stubGlobal('prksReadStoredTheme', () => 'dark')
    const commit = vi.fn()
    vi.stubGlobal('prksCommitTheme', commit)
    mountSurface()
    activateSettingsCategory('reading')
    await nextTick()
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = query
    search.dispatchEvent(new Event('input'))
    await nextTick()
    const match = document.querySelector<HTMLButtonElement>('.prks-settings-results button')!
    expect(match.textContent).toContain('Appearance')
    match.click()
    await nextTick()
    expect(settingsActiveCategory.value).toBe('general')
    expect(document.activeElement).toBe(document.querySelector('[data-prks-theme="dark"]'))
    expect(document.activeElement?.getAttribute('aria-pressed')).toBe('true')
    expect(commit).not.toHaveBeenCalled()
  })

  it('disambiguates repeated setting names by the displayed subsection or category', async () => {
    installMatchMedia(true)
    const wrapper = mountSurface()
    await nextTick()
    const input = wrapper.get('.prks-settings-search input')
    await input.setValue('current password')
    expect(wrapper.findAll('.prks-settings-results button')).toHaveLength(2)
    await input.setValue('sessions password')
    const results = wrapper.findAll('.prks-settings-results button')
    expect(results).toHaveLength(1)
    expect(results[0].get('.prks-settings-result__section').text()).toBe('Signed-in sessions')
    await input.setValue('account current')
    expect(wrapper.findAll('.prks-settings-results button')).toHaveLength(2)
  })

  it('combines category and setting terms and targets the preference without toggling it', async () => {
    installMatchMedia(true)
    const wrapper = mountSurface()
    await nextTick()
    const toggle = document.getElementById('prks-setting-pdf-remember-page')!
    const before = toggle.getAttribute('aria-checked')
    const input = wrapper.get('.prks-settings-search input')
    await input.setValue('  FILE    reading  ')
    const results = wrapper.findAll('.prks-settings-results button')
    expect(results).toHaveLength(1)
    expect(results[0].get('.prks-settings-result__section').text()).toBe('Reading & layout')
    await input.trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe(before)
  })

  it('moves through results, clears from the list, and returns focus to the search box', async () => {
    installMatchMedia(true)
    const wrapper = mountSurface()
    await nextTick()
    const input = wrapper.get<HTMLInputElement>('.prks-settings-search input')
    await input.setValue('pdf')
    const results = wrapper.findAll('.prks-settings-results button')
    expect(results.length).toBeGreaterThan(1)
    await input.trigger('keydown', { key: 'ArrowDown', isComposing: true })
    expect(document.activeElement).not.toBe(results[0].element)
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(results[0].element)
    await results[0].trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(results[1].element)
    await results[1].trigger('keydown', { key: 'Escape' })
    expect(input.element.value).toBe('')
    expect(document.activeElement).toBe(input.element)
    expect(wrapper.find('.prks-settings-results').exists()).toBe(false)
  })

  it('announces no matches through one status that stays mounted', async () => {
    installMatchMedia(true)
    const wrapper = mountSurface()
    await nextTick()
    const status = wrapper.get('.prks-settings-search [role="status"]').element
    expect(status.textContent).toBe('')
    await wrapper.get('.prks-settings-search input').setValue('zz no such setting')
    expect(wrapper.get('.prks-settings-search [role="status"]').element).toBe(status)
    expect(status.textContent).not.toBe('')
    expect(wrapper.find('.prks-settings-results').exists()).toBe(false)
  })

  it('finds a theme by its option and strips scope badges from setting names', async () => {
    installMatchMedia(true)
    const wrapper = mountSurface()
    await nextTick()
    const input = wrapper.get('.prks-settings-search input')
    await input.setValue('dark')
    expect(wrapper.get('.prks-settings-results button').text()).toContain('Appearance')
    await input.setValue('annotation author')
    const first = wrapper.get('.prks-settings-result__text')
    expect(first.text()).toContain('Annotation author')
    expect(first.text()).not.toContain('Library-wide')
    await wrapper.get('.prks-settings-search .prks-icon-btn').trigger('click')
    expect(document.activeElement).toBe(input.element)
    expect(wrapper.find('.prks-settings-results').exists()).toBe(false)
  })

  it('finds an inactive preference without changing it or remounting the backup panel', async () => {
    installMatchMedia(true)
    mountSurface()
    await nextTick()
    const backup = document.getElementById('prks-backup-download-btn')
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    const toggle = document.getElementById('prks-setting-pdf-remember-page')!
    const before = toggle.getAttribute('aria-checked')
    search.value = 'remember'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    document.querySelector<HTMLButtonElement>('.prks-settings-results button')!.click()
    await nextTick()
    expect(settingsActiveCategory.value).toBe('reading')
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe(before)
    expect(document.getElementById('prks-backup-download-btn')).toBe(backup)
  })

  it.each([
    ['reader', ['general', 'account', 'reading', 'export', 'players', 'diagnostics'], ['You', 'Library', 'Technical']],
    ['editor', ['general', 'account', 'reading', 'export', 'players', 'maintenance', 'diagnostics'], ['You', 'Library', 'Technical']],
    ['owner', ['general', 'account', 'reading', 'export', 'members', 'players', 'backup', 'storage', 'maintenance', 'diagnostics', 'deployment'],
      ['You', 'Library', 'Technical']],
  ])('shows a %s only the pages that the role can use', async (role, pages, headings) => {
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    document.body.innerHTML = '<div id="settings-modal"></div>'
    const fetchMock = vi.fn(async (_url: string) => Response.json({ auth_mode: 'loopback-owner', library: { role } }))
    vi.stubGlobal('fetch', fetchMock)
    activateSettingsCategory('storage')
    mountSurface()
    const shown = () => [...document.querySelectorAll('#prks-settings-nav [role="tab"]')]
      .map(tab => tab.id.replace('prks-settings-tab-', ''))
    await vi.waitFor(() => expect(shown()).toEqual(pages))
    expect([...document.querySelectorAll('#prks-settings-nav [role="tablist"]')]
      .map(list => document.getElementById(list.getAttribute('aria-labelledby')!)?.textContent)).toEqual(headings)
    expect(settingsActiveCategory.value).toBe(role === 'owner' ? 'storage' : 'general')

    const owns = role === 'owner'
    expect(document.querySelector<HTMLInputElement>('#annotation-author-input')?.readOnly).toBe(!owns)
    expect(document.querySelector('[data-prks-role="import-citation-style"]') !== null).toBe(owns)
    expect(document.querySelector('#prks-citation-style input:enabled') !== null).toBe(owns)
    expect(document.getElementById('prks-settings-perf-root') !== null).toBe(owns)
    const search = document.querySelector<HTMLInputElement>('.prks-settings-search input')!
    search.value = 'backup'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(document.querySelectorAll('.prks-settings-results button').length > 0).toBe(owns)
    expect(document.querySelector('[data-prks-role="import-citation-style-file"]') !== null).toBe(owns)
    search.value = 'citation style file'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(document.querySelectorAll('.prks-settings-results button')).toHaveLength(0)
  })

  it('hides nothing when a later opening cannot read the role', async () => {
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    document.body.innerHTML = '<div id="settings-modal"></div>'
    let offline = false
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (offline) throw new TypeError('Failed to fetch')
      return Response.json({ auth_mode: 'session', library: { role: 'reader' } })
    }))
    mountSurface()
    const tabs = () => document.querySelectorAll('#prks-settings-nav [role="tab"]').length
    await vi.waitFor(() => expect(tabs()).toBe(6))
    offline = true
    settingsOpenCount.value += 1
    await vi.waitFor(() => expect(tabs()).toBe(11))
    expect(document.querySelector<HTMLInputElement>('#annotation-author-input')?.readOnly).toBe(false)
  })

  it('switches categories from the keyboard without removing inactive panels', async () => {
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    mountSurface()
    await nextTick()
    const backup = document.getElementById('prks-backup-download-btn')
    expect(backup).not.toBeNull()
    const general = document.getElementById('prks-settings-tab-general')
    expect(general).toBeInstanceOf(HTMLButtonElement)
    general?.focus()
    general?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(document.activeElement?.id).toBe('prks-settings-tab-account')
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(document.activeElement?.id).toBe('prks-settings-tab-reading')
    await nextTick()
    const readingPanel = document.getElementById('prks-settings-panel-reading')
    expect(readingPanel?.getAttribute('aria-labelledby')).toBe('prks-settings-tab-reading')
    expect(document.activeElement?.getAttribute('aria-controls')).toBe('prks-settings-panel-reading')
    expect(readingPanel?.hasAttribute('hidden')).toBe(false)
    expect(readingPanel?.hasAttribute('inert')).toBe(false)
    expect(document.getElementById('prks-settings-panel-general')?.hasAttribute('hidden')).toBe(true)
    expect(document.getElementById('prks-settings-panel-general')?.hasAttribute('inert')).toBe(true)
    expect(document.getElementById('prks-backup-download-btn')).toBe(backup)
    const reading = document.getElementById('prks-settings-tab-reading')
    reading?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    expect(document.activeElement?.id).toBe('prks-settings-tab-deployment')
    reading?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    expect(document.activeElement?.id).toBe('prks-settings-tab-general')
    for (const [key, next] of [
      ['ArrowUp', 'deployment'], ['ArrowRight', 'general'], ['ArrowLeft', 'deployment'], ['ArrowDown', 'general'],
    ]) {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      expect(document.activeElement?.id).toBe('prks-settings-tab-' + next)
    }
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.getElementById('prks-settings-nav')?.dispatchEvent(escape)
    expect(escape.defaultPrevented).toBe(false)
  })

  it('keeps an unsaved name for Retry and restores the confirmed author for new annotations', async () => {
    vi.useFakeTimers()
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({ annotation_author: 'Sam' }))
    window.__prksAnnotationAuthor = 'Sam'
    const cache = vi.fn()
    window.prksSetAnnotationAuthorCache = cache
    const patch = vi.fn().mockRejectedValueOnce(new Error('private detail')).mockResolvedValue({})
    window.prksPatchAppSettings = patch
    mountSurface()
    await vi.advanceTimersByTimeAsync(0)
    const input = document.getElementById('annotation-author-input') as HTMLInputElement
    input.value = 'Mira'
    input.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(450)
    input.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(450)
    expect(patch).toHaveBeenCalledTimes(1)
    expect(cache).toHaveBeenLastCalledWith('Sam')
    expect(input.value).toBe('Mira')
    const status = document.getElementById('prks-author-status')
    expect(status?.textContent).toContain('Name not saved')
    expect(status?.textContent).not.toContain('private detail')
    const retry = document.getElementById('prks-author-retry') as HTMLButtonElement
    retry.focus()
    retry.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(document.activeElement).toBe(input)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(cache).toHaveBeenLastCalledWith('Mira')
    expect(status?.textContent).toContain('Name saved')
    delete window.__prksAnnotationAuthor
    vi.useRealTimers()
  })

  it('rolls a failed name back to the author a later settings read confirmed', async () => {
    vi.useFakeTimers()
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    window.__prksAnnotationAuthor = ''
    const cache = vi.fn()
    window.prksSetAnnotationAuthorCache = cache
    window.prksPatchAppSettings = vi.fn().mockRejectedValue(new Error('unavailable'))
    mountSurface()
    await vi.advanceTimersByTimeAsync(0)
    const input = document.getElementById('annotation-author-input') as HTMLInputElement
    window.dispatchEvent(new CustomEvent('prks:app-settings-read', { detail: { annotation_author: 'Sam' } }))
    await nextTick()
    expect(input.value).toBe('Sam')
    input.value = 'Mira'
    input.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(450)
    expect(cache).toHaveBeenLastCalledWith('Sam')
    expect(input.value).toBe('Mira')
    delete window.__prksAnnotationAuthor
    vi.useRealTimers()
  })

  it('does not let a late initial read replace a successful save while a second edit is pending', async () => {
    vi.useFakeTimers()
    installMatchMedia(false)
    let finishRead!: (settings: unknown) => void
    const initial = new Promise((resolve) => { finishRead = resolve })
    window.prksLoadAppSettings = () => initial
    const cache = vi.fn()
    window.prksSetAnnotationAuthorCache = cache
    window.prksPatchAppSettings = vi.fn().mockResolvedValueOnce({ annotation_author: 'Saved' })
      .mockRejectedValueOnce(new Error('unavailable'))
    mountSurface()
    await nextTick()
    const input = document.getElementById('annotation-author-input') as HTMLInputElement
    input.value = 'Saved'
    input.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(450)
    input.value = 'Draft'
    input.dispatchEvent(new Event('input'))
    finishRead({ annotation_author: 'Old' })
    await vi.advanceTimersByTimeAsync(450)
    expect(cache).toHaveBeenLastCalledWith('Saved')
    expect(input.value).toBe('Draft')
    vi.useRealTimers()
  })

  it('sends only the latest waiting name after an earlier save settles', async () => {
    vi.useFakeTimers()
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    let release!: () => void
    const patch = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
      .mockResolvedValue({})
    window.prksPatchAppSettings = patch
    mountSurface()
    await vi.advanceTimersByTimeAsync(0)
    const input = document.getElementById('annotation-author-input') as HTMLInputElement
    for (const name of ['First', 'Second', 'Last']) {
      input.value = name
      input.dispatchEvent(new Event('input'))
      await vi.advanceTimersByTimeAsync(450)
    }
    expect(patch).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(patch).toHaveBeenLastCalledWith({ annotation_author: 'Last' })
    expect(input.value).toBe('Last')
    vi.useRealTimers()
  })

  it('keeps a typed annotation author when the category changes and patches through the settings API', async () => {
    vi.useFakeTimers()
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    const cache = vi.fn()
    const patch = vi.fn(async () => ({}))
    window.prksSetAnnotationAuthorCache = cache
    window.prksPatchAppSettings = patch
    mountSurface()
    await nextTick()
    const input = document.getElementById('annotation-author-input')
    expect(input).toBeInstanceOf(HTMLInputElement)
    if (!(input instanceof HTMLInputElement)) return
    input.value = 'Persisted Author'
    input.dispatchEvent(new Event('input'))
    expect(cache).toHaveBeenCalledWith('Persisted Author')
    expect(patch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(450)
    expect(patch).toHaveBeenCalledWith({ annotation_author: 'Persisted Author' })
    document.getElementById('prks-settings-tab-reading')?.click()
    await nextTick()
    document.getElementById('prks-settings-tab-general')?.click()
    await nextTick()
    expect((document.getElementById('annotation-author-input') as HTMLInputElement).value).toBe('Persisted Author')
    vi.useRealTimers()
  })

  it('uses one switch for the label, description and track of a reading preference', async () => {
    installMatchMedia(true)
    const save = vi.fn()
    vi.stubGlobal('prksGetMobileWorkNotesRightEnabled', () => false)
    vi.stubGlobal('prksSetMobileWorkNotesRightEnabled', save)
    const wrapper = mountSurface()
    await wrapper.get('#prks-settings-tab-reading').trigger('click')
    const control = wrapper.get('#prks-setting-mobile-work-notes-right')
    expect(control.attributes('role')).toBe('switch')
    expect(control.attributes('aria-checked')).toBe('false')
    const label = control.get('#' + control.attributes('aria-labelledby'))
    const hint = control.get('#' + control.attributes('aria-describedby'))
    expect(label.text()).toContain('Research notes')
    expect(hint.text()).toContain('Split-view tiles')
    await label.trigger('click')
    expect(control.attributes('aria-checked')).toBe('true')
    await hint.get('strong').trigger('click')
    expect(control.attributes('aria-checked')).toBe('false')
    await control.get('.prks-toggle__track').trigger('click')
    expect(save.mock.calls).toEqual([[true], [false], [true]])
  })

  it('writes device toggles through the existing preference functions', async () => {
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    window.prksGetHintsEnabled = () => false
    const setHints = vi.fn()
    const applyHints = vi.fn()
    const closeHints = vi.fn()
    const applyMobile = vi.fn()
    window.prksSetHintsEnabled = setHints
    window.prksApplyHintsPreferenceToDocument = applyHints
    window.prksCloseHintPopover = closeHints
    window.prksGetForceMobileEnabled = () => false
    window.prksApplyForceMobileEnabled = applyMobile
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    mountSurface()
    await nextTick()
    document.getElementById('prks-lbl-ui-hints')?.click()
    expect(setHints).toHaveBeenCalledExactlyOnceWith(true)
    expect(applyHints).toHaveBeenCalled()
    expect(closeHints).toHaveBeenCalled()
    document.getElementById('prks-settings-tab-reading')?.click()
    await nextTick()
    document.getElementById('prks-setting-force-mobile')?.click()
    expect(applyMobile).toHaveBeenCalledWith(true)
    expect(setItem).not.toHaveBeenCalled()
  })

  it('derives the BibTeX summary from the same flags as the toggles', async () => {
    installMatchMedia(false)
    window.PRKS_BIBTEX_EXPORT_FIELD_DEFS = [
      ['author', 'Author'],
      ['year', 'Year'],
    ]
    window.prksLoadAppSettings = vi.fn(async () => ({ bibtex_export_fields: { author: true, year: true } }))
    window.__prksBibtexExportFields = { author: true, year: true }
    const patch = vi.fn(async () => ({}))
    window.prksPatchAppSettings = patch
    window.prksSetBibtexExportFieldsCache = vi.fn()
    mountSurface()
    document.getElementById('prks-settings-tab-export')?.click()
    await nextTick()
    await nextTick()
    const summary = document.getElementById('prks-bibtex-export-summary')
    expect(summary?.textContent).toBe('2 of 2 fields included')
    const fieldsHost = document.getElementById('prks-bibtex-export-fields')
    expect(fieldsHost?.classList.contains('prks-bibtex-export-toggles')).toBe(true)
    const first = document.querySelector<HTMLButtonElement>('#prks-bibtex-export-fields button.prks-toggle')
    expect(first?.getAttribute('aria-checked')).toBe('true')
    first?.click()
    await nextTick()
    expect(first?.getAttribute('aria-checked')).toBe('false')
    expect(summary?.textContent).toBe('1 of 2 fields included')
    document.getElementById('prks-lbl-bibtex-export-author')?.click()
    await nextTick()
    expect(first?.getAttribute('aria-checked')).toBe('true')
    expect(summary?.textContent).toBe('2 of 2 fields included')
  })

  it('does not restore a backup until the separate confirmation is submitted', async () => {
    installMatchMedia(false)
    window.prksLoadAppSettings = vi.fn(async () => ({}))
    // The confirmation is its own dialog in the modal host; openModal shows
    // it and runs its opening.
    mounted.push(mount(SettingsDialogs, {
      attachTo: document.body,
      global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
    }))
    const overview = { last_backup: null, library: { works: 1, pdf_files: 0, persons: 0, annotations: 0, changed_at: null }, recordings: { files: 0, bytes: 0 } }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(overview), { status: 200, headers: { 'Content-Type': 'application/json' } })))
    const open = vi.fn((id: string) => {
      showDialog(id)
      beginOpening(id)
    })
    const stage = vi.fn(async () => ({ token: 'staged-token', summary: { works: 1 }, warnings: [] }))
    const restore = vi.fn(async () => {
      throw new Error('stop before reload')
    })
    window.openModal = open
    window.prksStageBackup = stage
    window.prksRestoreBackup = restore
    mountSurface()
    await nextTick()

    document.getElementById('prks-backup-restore-btn')?.click()
    document.getElementById('prks-backup-verify-btn')?.click()
    await nextTick()
    expect(document.getElementById('prks-backup-verify-btn')?.hasAttribute('disabled')).toBe(true)
    expect(document.getElementById('prks-backup-restore-status')?.textContent).toBe('')
    expect(open).not.toHaveBeenCalled()
    expect(stage).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()

    const input = document.getElementById('prks-backup-file-input') as HTMLInputElement
    const file = new File(['backup-bytes'], 'library.prks-backup', { type: 'application/octet-stream' })
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: {
        0: file,
        length: 1,
        item: (index: number) => (index === 0 ? file : null),
      },
    })
    input.dispatchEvent(new Event('change'))
    await nextTick()
    expect(document.getElementById('prks-backup-verify-btn')?.hasAttribute('disabled')).toBe(false)
    document.getElementById('prks-backup-verify-btn')?.click()
    await nextTick()
    await Promise.resolve()
    await nextTick()
    expect(stage).toHaveBeenCalledTimes(1)
    expect(document.getElementById('prks-backup-restore-status')?.textContent).toBe('Backup verified')
    expect(document.getElementById('prks-backup-verified-panel')?.classList.contains('hidden')).toBe(false)

    document.getElementById('prks-backup-restore-btn')?.click()
    expect(open).toHaveBeenCalledWith('prks-restore-confirm-modal')
    expect(dialogState.active).toBe('prks-restore-confirm-modal')
    expect(restore).not.toHaveBeenCalled()

    const confirmInput = document.getElementById('prks-restore-confirm-input') as HTMLInputElement
    const confirmSubmit = document.getElementById('prks-restore-confirm-submit') as HTMLButtonElement
    expect(document.activeElement).toBe(confirmInput)
    await vi.waitFor(() => expect(confirmInput.readOnly).toBe(false))
    confirmInput.value = 'restore'
    confirmInput.dispatchEvent(new Event('input'))
    await nextTick()
    expect(confirmSubmit.disabled).toBe(true)
    confirmSubmit.click()
    expect(restore).not.toHaveBeenCalled()
    confirmInput.value = 'RESTORE'
    confirmInput.dispatchEvent(new Event('input'))
    await nextTick()
    expect(confirmSubmit.disabled).toBe(false)
    confirmSubmit.click()
    await nextTick()
    await Promise.resolve()
    await nextTick()
    expect(restore).toHaveBeenCalledWith('staged-token')
    // A failed restore says so in the dialog and in the panel, and frees both.
    expect(document.getElementById('prks-restore-confirm-status')?.textContent).toBe('stop before reload')
    expect(document.getElementById('prks-backup-restore-status')?.textContent).toBe('stop before reload')
    expect(confirmInput.disabled).toBe(false)

    // A new opening starts blank.
    document.getElementById('prks-backup-restore-btn')?.click()
    await nextTick()
    expect(confirmInput.value).toBe('')
    expect(document.getElementById('prks-restore-confirm-status')?.textContent).toBe('')
  })
})
