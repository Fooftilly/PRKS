import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dialogsClosed } from '../../modal/dialogs'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, resetSettingsNavigationForTests, settingsOpenCount } from './navigation'
import SettingsAccountSessions from './SettingsAccountSessions.vue'
import { settingsPanelHost } from './test-support/panel'

const CURRENT = 'the current long passphrase'
const ROWS = [
  { id: 'aaaa', created_at: '2026-12-01T10:00:00+00:00', last_used_at: '2026-12-10T10:00:00+00:00',
    expires_at: '2026-12-17T10:00:00+00:00', current: true,
    browser: 'Firefox', system: 'Linux', trusted: true, name: 'Office laptop' },
  { id: 'bbbb', created_at: '2026-11-20T10:00:00+00:00', last_used_at: '2026-12-02T10:00:00+00:00',
    expires_at: '2026-12-09T10:00:00+00:00', current: false,
    browser: null, system: null, trusted: null, name: null },
]

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

type Answer = { status: number; body: unknown }

function answers(end: Answer, rows: unknown[] = ROWS): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    const { status, body } = String(url).endsWith('/api/account/sessions') ? { status: 200, body: { sessions: rows } } : end
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function ends(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/api/account/sessions/end'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
}

async function mountPanel(attach = false): Promise<VueWrapper> {
  activateSettingsCategory('account')
  const wrapper = mount(SettingsAccountSessions, {
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
    ...(attach ? { attachTo: settingsPanelHost() } : {}),
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

describe('SettingsAccountSessions', () => {
  it('keeps Enter scoped to the selected session after prompting for the password', async () => {
    const fetchMock = answers({ status: 200, body: { ended: 1, signed_out: false } })
    const wrapper = await mountPanel()
    const status = wrapper.get('.prks-sr-only[role="status"]')
    expect(status.text()).toBe('')
    await wrapper.get('#prks-account-end-bbbb').trigger('click')
    expect(ends(fetchMock)).toEqual([])
    expect(wrapper.find('#prks-account-end-others').exists()).toBe(false)
    expect(wrapper.get('.prks-sr-only[role="status"]').element).toBe(status.element)
    expect(status.text()).toMatch(/^Sign out Unknown device, signed in /)
    await wrapper.get('#prks-account-sessions-current').setValue(CURRENT)
    await wrapper.get('#prks-account-sessions-form').trigger('submit')
    await flushPromises()
    expect(ends(fetchMock)).toEqual([{ current_password: CURRENT, session_id: 'bbbb' }])
  })

  it('drops the target and password on both Cancel and close', async () => {
    const fetchMock = answers({ status: 200, body: {} })
    const wrapper = await mountPanel()
    for (const action of ['cancel', 'close']) {
      await wrapper.get('#prks-account-end-bbbb').trigger('click')
      const field = wrapper.get('#prks-account-sessions-current')
      await field.setValue(CURRENT)
      if (action === 'cancel') await wrapper.get('#prks-account-sessions-form button:last-child').trigger('click')
      else dialogsClosed()
      await flushPromises()
      expect((field.element as HTMLInputElement).value).toBe('')
      expect(wrapper.find('#prks-account-end-others').exists()).toBe(true)
    }
    expect(ends(fetchMock)).toEqual([])
  })

  it('moves focus from a Retry that loaded the list into the list, not to Sign out', async () => {
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      reads += 1
      const ok = reads > 1
      return new Response(JSON.stringify(ok ? { sessions: ROWS } : { error: 'unavailable' }), {
        status: ok ? 200 : 503, headers: { 'Content-Type': 'application/json' },
      })
    }))
    const wrapper = await mountPanel(true)
    await vi.waitFor(() => expect(wrapper.find('.prks-inline-message--error').exists()).toBe(true))
    const retry = wrapper.findAll('button').find(button => button.text() === 'Try again')!
    ;(retry.element as HTMLButtonElement).focus()
    await retry.trigger('click')
    await vi.waitFor(() => expect(wrapper.find('#prks-account-sessions').exists()).toBe(true))
    await flushPromises()
    expect(document.activeElement?.id).toBe('prks-account-name-aaaa')
  })

  it('lists the sessions and marks this browser', async () => {
    answers({ status: 200, body: {} })
    vi.stubGlobal('prksBrowserScope', { signOut: vi.fn(), resolve: async () => ({}), trustedDevice: async () => true })
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('#prks-account-sessions li')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('This browser')
    expect(rows[0].text()).toContain('Office laptopThis browserFirefox on Linux · Trusted device')
    expect(rows[0].find('#prks-account-end-aaaa').exists()).toBe(false)
    expect(rows[1].text()).toContain('Unknown device')
    expect(rows[1].text()).not.toMatch(/Trusted|Shared|This browser/)
    expect(rows[1].get('#prks-account-end-bbbb').attributes('aria-label')).toMatch(/^Sign out Unknown device, signed in /)
    expect(wrapper.get('#prks-account-sign-out').text()).toBe('Sign out of this browser')
  })

  it.each([
    [{ browser: 'Safari', system: 'iPhone', trusted: false }, 'Safari on iPhoneShared device'],
    [{ browser: 'Chrome', system: null, trusted: null }, 'Chrome'],
    [{ browser: null, system: 'Windows', trusted: null }, 'Windows'],
    [{ browser: null, system: null, trusted: null, name: 'Phone' }, 'Phone'],
  ])('describes the device %j', async (device, shown) => {
    answers({ status: 200, body: {} }, [{ ...ROWS[1], ...device }])
    const wrapper = await mountPanel()
    expect(wrapper.get('#prks-account-sessions li').text()).toMatch(new RegExp(`^${shown}Signed in `))
  })

  async function startNaming(answer: () => Answer) {
    const sent: { url: string; body: unknown }[] = []
    let name: string | null = null
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'PATCH') {
        return new Response(JSON.stringify({ sessions: [ROWS[0], { ...ROWS[1], name }] }), { status: 200 })
      }
      const body = JSON.parse(String(init.body)) as { name: string }
      sent.push({ url: String(url), body })
      const { status, body: reply } = answer()
      if (status === 200) name = body.name
      return new Response(JSON.stringify(reply), { status })
    }))
    const wrapper = await mountPanel(true)
    await wrapper.get('#prks-account-name-bbbb').trigger('click')
    await flushPromises()
    const field = wrapper.get('#prks-account-session-name-bbbb')
    expect(document.activeElement).toBe(field.element)
    return { wrapper, field, sent }
  }

  it('names a device, shows the name and returns focus', async () => {
    const { wrapper, field, sent } = await startNaming(() => ({ status: 200, body: {} }))
    await field.setValue('  Tablet ')
    await wrapper.get('#prks-account-sessions form').trigger('submit')
    await flushPromises()
    expect(sent).toEqual([{ url: expect.stringMatching(/\/api\/account\/sessions\/bbbb$/), body: { name: 'Tablet' } }])
    expect(wrapper.findAll('#prks-account-sessions li')[1].text()).toContain('Tablet')
    expect(wrapper.text()).toContain('The device name was saved.')
    expect(document.activeElement?.id).toBe('prks-account-name-bbbb')
  })

  it('keeps a refused name in the field', async () => {
    const { wrapper, field } = await startNaming(() => ({ status: 400, body: { error: 'invalid_name' } }))
    await field.setValue('Tablet')
    await wrapper.get('#prks-account-sessions form').trigger('submit')
    await flushPromises()
    expect((wrapper.get('#prks-account-session-name-bbbb').element as HTMLInputElement).value).toBe('Tablet')
    expect(wrapper.get('#prks-account-session-name-bbbb-error').text()).toMatch(/^Use up to 60 letters/)
  })

  it('reads the list again when the answer to a new name was lost, and keeps the typed name', async () => {
    const { wrapper, field } = await startNaming(() => ({ status: 500, body: {} }))
    answers({ status: 500, body: {} }, [ROWS[0], { ...ROWS[1], name: 'Tablet' }])
    await field.setValue('Tablet')
    await wrapper.get('#prks-account-sessions form').trigger('submit')
    await flushPromises()
    expect((wrapper.get('#prks-account-session-name-bbbb').element as HTMLInputElement).value).toBe('Tablet')
    await wrapper.get('#prks-account-sessions form [data-prks-escape-cancel]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('#prks-account-sessions li')[1].text()).toContain('Tablet')
  })

  it('closes the form of a device that has signed out in the meantime', async () => {
    const { wrapper, field } = await startNaming(() => ({ status: 404, body: { error: 'session_not_found' } }))
    answers({ status: 404, body: { error: 'session_not_found' } }, ROWS.slice(0, 1))
    await field.setValue('Tablet')
    await wrapper.get('#prks-account-sessions form').trigger('submit')
    await flushPromises()
    expect(wrapper.findAll('#prks-account-sessions li')).toHaveLength(1)
    expect(wrapper.find('#prks-account-sessions form').exists()).toBe(false)
    expect(wrapper.text()).toContain('That session has already ended.')
    expect(document.activeElement?.id).toBe('prks-account-name-aaaa')
  })

  it('cancels a name without a request', async () => {
    const { wrapper, sent } = await startNaming(() => ({ status: 200, body: {} }))
    await wrapper.get('#prks-account-sessions form [data-prks-escape-cancel]').trigger('click')
    await flushPromises()
    expect(sent).toEqual([])
    expect(document.activeElement?.id).toBe('prks-account-name-bbbb')
  })

  it('asks for the current password before ending anything', async () => {
    const fetchMock = answers({ status: 200, body: { ended: 1, signed_out: false } })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-sessions-form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('#prks-account-sessions-current-error').text()).toBe('Enter your current password.')
    expect(ends(fetchMock)).toEqual([])
  })

  it('signs out every other session and clears the password', async () => {
    const fetchMock = answers({ status: 200, body: { ended: 1, signed_out: false } })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-sessions-current').setValue(CURRENT)
    await wrapper.get('#prks-account-sessions-form').trigger('submit')
    await flushPromises()
    expect(ends(fetchMock)).toEqual([{ current_password: CURRENT, others: true }])
    expect(wrapper.text()).toContain('1 other session was signed out.')
    expect((wrapper.get('#prks-account-sessions-current').element as HTMLInputElement).value).toBe('')
  })

  it('says how many sessions the server signed out', async () => {
    answers({ status: 200, body: { ended: 3, signed_out: false } })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-sessions-current').setValue(CURRENT)
    await wrapper.get('#prks-account-sessions-form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('3 other sessions were signed out.')
  })

  it('reads the list again when Settings reopens on Account', async () => {
    const fetchMock = answers({ status: 200, body: {} })
    await mountPanel()
    const listed = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/account/sessions')).length
    const before = listed()
    settingsOpenCount.value += 1
    await flushPromises()
    expect(listed()).toBe(before + 1)
  })

  it('signs out one session by its id', async () => {
    const fetchMock = answers({ status: 200, body: { ended: 1, signed_out: false } })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-sessions-current').setValue(CURRENT)
    await wrapper.get('#prks-account-end-bbbb').trigger('click')
    await flushPromises()
    expect(ends(fetchMock)).toEqual([{ current_password: CURRENT, session_id: 'bbbb' }])
    expect(wrapper.text()).toContain('The session was signed out.')
  })

  it.each([
    [{ status: 403, body: { error: 'current_password_invalid' } }, '#prks-account-sessions-current-error',
      'The current password is wrong.'],
    [{ status: 404, body: { error: 'session_not_found' } }, null, 'That session has already ended.'],
    [{ status: 429, body: { error: 'too_many_attempts' } }, null, 'Too many attempts. Wait a few minutes, then try again.'],
  ])('shows a refusal', async (end, field, message) => {
    answers(end)
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-sessions-current').setValue(CURRENT)
    await wrapper.get('#prks-account-sessions-form').trigger('submit')
    await flushPromises()
    if (field) expect(wrapper.get(field).text()).toBe(message)
    else expect(wrapper.text()).toContain(message)
  })

  it('says when no other session is signed in', async () => {
    answers({ status: 200, body: {} }, [ROWS[0]])
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('No other session is signed in.')
    expect(wrapper.find('#prks-account-sessions-form').exists()).toBe(false)
  })

  it('signs a trusted device out through the browser scope and keeps its data', async () => {
    answers({ status: 200, body: {} })
    const signOut = vi.fn(async (_options?: { removeData?: boolean }) => undefined)
    vi.stubGlobal('prksBrowserScope', { signOut, resolve: async () => ({}), trustedDevice: async () => true })
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    const wrapper = await mountPanel()
    expect(wrapper.get('[data-device-trust]').text()).toContain('trusted device')
    expect(wrapper.get('#prks-account-remove-data').text()).toBe("Sign out and remove this account's data")
    await wrapper.get('#prks-account-sign-out').trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledOnce()
    expect(signOut.mock.calls[0]?.[0]).toBeUndefined()
    expect(reload).toHaveBeenCalledOnce()
  })

  it('keeps the data only while the device is still trusted when Sign out is pressed', async () => {
    answers({ status: 200, body: {} })
    const signOut = vi.fn(async (_options?: { removeData?: boolean }) => undefined)
    let trusted = true
    vi.stubGlobal('prksBrowserScope', { signOut, resolve: async () => ({}), trustedDevice: async () => trusted })
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    const wrapper = await mountPanel(true)
    trusted = false
    await wrapper.get('#prks-account-sign-out').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(wrapper.get('[data-device-trust]').attributes('data-trust')).toBe('shared')
    expect(wrapper.find('#prks-account-sign-out').exists()).toBe(false)
    expect(document.activeElement?.id).toBe('prks-account-remove-data')
  })

  it('offers a shared device only the sign-out that removes its data', async () => {
    answers({ status: 200, body: {} })
    const signOut = vi.fn(async (_options?: { removeData?: boolean }) => ({ removal: { removed: true, kept: [] } }))
    vi.stubGlobal('prksBrowserScope', { signOut, resolve: async () => ({}), trustedDevice: async () => false })
    vi.stubGlobal('prksSync', { store: { listOperations: async () => [], listRestored: async () => [] } })
    vi.stubGlobal('prksEditorRecovery', {
      diagnostics: () => ({
        inventory: async () => ({ storage: 'ok', emergencyStorage: 'ok', drafts: [], unreadable: [], emergency: [], unreadableEmergency: [] }),
      }),
    })
    vi.stubGlobal('prksSavedWorkspaceIds', async () => [])
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    const wrapper = await mountPanel()
    expect(wrapper.get('[data-device-trust]').text()).toContain('shared device')
    expect(wrapper.find('#prks-account-sign-out').exists()).toBe(false)
    const button = wrapper.get('#prks-account-remove-data')
    expect(button.text()).toBe('Sign out of this browser')
    await button.trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledWith({ removeData: true })
    expect(reload).toHaveBeenCalledOnce()
  })

  it('offers no sign-out that keeps the data while the device is not known', async () => {
    answers({ status: 200, body: {} })
    vi.stubGlobal('prksBrowserScope', { signOut: vi.fn(), resolve: async () => null, trustedDevice: async () => null })
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-device-trust]').exists()).toBe(false)
    expect(wrapper.find('#prks-account-sign-out').exists()).toBe(false)
    expect(wrapper.get('#prks-account-remove-data').text()).toBe('Sign out of this browser')
  })
})
