import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatters } from '../../i18n'
import { dialogsClosed } from '../../modal/dialogs'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, resetSettingsNavigationForTests, registerSettingsNavigationBridge, settingsOpenCount } from './navigation'
import SettingsMembers from './SettingsMembers.vue'
import { settingsPanelHost } from './test-support/panel'

const CODE = 'Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4cXV1eHF1dXg'
const OWNER = {
  user_id: 'U-OWNER', login: 'Owner', display_name: 'Owner', role: 'owner', disabled: false,
  setup_pending: false, setup_code_expires_at: null, created_at: null, you: true,
}
const EDITOR = {
  user_id: 'U-ED', login: 'alice', display_name: 'Alice', role: 'editor', disabled: false,
  setup_pending: false, setup_code_expires_at: null, created_at: null, you: false,
}

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

type Answer = { status: number; body: unknown }
type Route = (method: string, url: string, body: unknown) => Answer | undefined | Promise<Answer | undefined>

function serve(route: Route, members: unknown[] = [OWNER, EDITOR], authMode = 'session'): ReturnType<typeof vi.fn> {
  const handler = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = init?.body ? JSON.parse(String(init.body)) as unknown : null
    const answer = (await route(method, String(url), body))
      ?? (method === 'GET' && String(url).endsWith('/api/members') ? { status: 200, body: { members } } : undefined)
      ?? (method === 'GET' && String(url).endsWith('/api/session') ? { status: 200, body: { auth_mode: authMode } } : undefined)
      ?? { status: 500, body: {} }
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', handler)
  vi.stubGlobal('prksRequest', handler)
  return handler
}

function calls(handler: ReturnType<typeof vi.fn>, method: string): Array<{ url: string; body: unknown; headers: unknown }> {
  return handler.mock.calls
    .filter(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === method)
    .map(([url, init]) => ({
      url: String(url),
      body: (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) as unknown : null,
      headers: (init as RequestInit).headers,
    }))
}

async function mountPanel(attach = false): Promise<VueWrapper> {
  activateSettingsCategory('members')
  const wrapper = mount(SettingsMembers, {
    attachTo: attach ? settingsPanelHost() : undefined,
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

function row(wrapper: VueWrapper, login: string) {
  return wrapper.get(`[data-prks-member="${login}"]`)
}

describe('SettingsMembers', () => {
  it('reads nothing until the category is open', async () => {
    const handler = serve(() => undefined)
    activateSettingsCategory('general')
    mounted.push(mount(SettingsMembers, {
      global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
    }))
    await flushPromises()
    expect(handler).not.toHaveBeenCalled()
  })

  it('lists members and offers no action on the owner’s own account but the role', async () => {
    serve(() => undefined)
    const wrapper = await mountPanel()
    const own = row(wrapper, 'Owner')
    expect(own.text()).toContain('You')
    expect(own.findAll('[data-prks-member-action]').map((button) => button.attributes('data-prks-member-action'))).toEqual(['role'])
    const alice = row(wrapper, 'alice')
    expect(alice.text()).toContain('Alice (alice)')
    expect(alice.get('[data-prks-member-action="code"]').text()).toBe('Reset password')
    expect(alice.get('[data-prks-member-action="role"]').text()).toBe('Editor')
    expect(alice.get('[data-prks-member-action="disable"]').attributes('aria-label')).toContain('Alice (alice)')
    // Unfamiliar actions keep a visible label; only the trash Remove is compact.
    expect(['code', 'disable', 'remove'].map((action) =>
      alice.get(`[data-prks-member-action="${action}"]`).classes().includes('prks-btn--compact'))).toEqual([false, false, true])
  })

  it('shows the reset code once and forgets it when Settings reopens', async () => {
    const handler = serve((method, url) => method === 'POST' && url.endsWith('/U-ED/setup-code')
      ? { status: 201, body: { setup_code: CODE, expires_at: '2026-12-17T10:00:00+00:00' } }
      : undefined)
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="code"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-prks-member-code]').text()).toBe(CODE)
    expect(wrapper.text()).toContain('Give this code to Alice (alice). On the sign-in page they select “Set up with a code”')
    const posts = calls(handler, 'POST')
    expect(posts.map((call) => call.url)).toEqual(['/api/members/U-ED/setup-code'])
    expect((posts[0].headers as Record<string, string>)['PRKS-Request-Key']).toBeTruthy()
    settingsOpenCount.value += 1
    await flushPromises()
    expect(wrapper.find('[data-prks-member-code]').exists()).toBe(false)
  })

  it('keeps every code until it is hidden, and asks before a close loses one', async () => {
    let issued = 0
    serve((method, url) => method === 'POST' && url.endsWith('/setup-code')
      ? { status: 201, body: { setup_code: `CODE-${++issued}`, expires_at: '2026-12-17T10:00:00+00:00' } }
      : undefined, [OWNER, EDITOR, { ...EDITOR, user_id: 'U-TWO', login: 'bob', display_name: 'Bob' }])
    const copied: string[] = []
    window.prksCopyTextToClipboard = async (text) => { copied.push(text) }
    const ask = vi.fn(async (_options: { message: string }) => false)
    window.prksConfirmDialog = ask
    const close = vi.fn()
    registerSettingsNavigationBridge()
    const wrapper = await mountPanel()
    expect(window.prksHoldSettingsClose?.(close)).toBe(false)
    for (const login of ['alice', 'bob']) {
      await row(wrapper, login).get('[data-prks-member-action="code"]').trigger('click')
      await flushPromises()
    }
    expect(wrapper.findAll('[data-prks-member-code]').map((code) => code.text())).toEqual(['CODE-1', 'CODE-2'])

    await row(wrapper, 'alice').get('[data-prks-member-action="copy-code"]').trigger('click')
    await flushPromises()
    expect(row(wrapper, 'alice').get('[data-prks-member-action="copy-code"]').text()).toBe('Copied')
    expect(window.prksHoldSettingsClose?.(close)).toBe(true)
    expect(ask.mock.calls[0][0].message).toContain('The code for Bob (bob) was not copied')
    await flushPromises()
    expect(close).not.toHaveBeenCalled()

    ask.mockResolvedValueOnce(true)
    window.prksHoldSettingsClose?.(close)
    await flushPromises()
    expect(close).toHaveBeenCalledTimes(1)

    await row(wrapper, 'bob').get('[data-prks-member-action="copy-steps"]').trigger('click')
    await flushPromises()
    expect(copied[0]).toBe('CODE-1')
    for (const part of [window.location.origin, 'bob', 'CODE-2', 'Set up with a code', formatters().dateTime('2026-12-17T10:00:00+00:00')]) {
      expect(copied[1]).toContain(part)
    }
    expect(window.prksHoldSettingsClose?.(close)).toBe(false)
    await row(wrapper, 'alice').get('[data-prks-member-action="hide-code"]').trigger('click')
    expect(wrapper.findAll('[data-prks-member-code]').map((code) => code.text())).toEqual(['CODE-2'])
  })

  it('counts a code as copied only by its own copy', async () => {
    serve((method, url) => method === 'POST' && url.endsWith('/setup-code')
      ? { status: 201, body: { setup_code: url.includes('U-ED') ? 'FOR-ALICE' : 'FOR-BOB', expires_at: '2026-12-17T10:00:00+00:00' } }
      : undefined, [OWNER, EDITOR, { ...EDITOR, user_id: 'U-TWO', login: 'bob', display_name: 'Bob' }])
    let refuse!: (error: Error) => void
    window.prksCopyTextToClipboard = (text) => text === 'FOR-BOB' ? Promise.resolve() : new Promise((_, reject) => { refuse = reject })
    const ask = vi.fn(async (_options: { message: string }) => false)
    window.prksConfirmDialog = ask
    registerSettingsNavigationBridge()
    const wrapper = await mountPanel()
    for (const login of ['alice', 'bob']) {
      await row(wrapper, login).get('[data-prks-member-action="code"]').trigger('click')
      await flushPromises()
    }
    for (const login of ['alice', 'bob']) await row(wrapper, login).get('[data-prks-member-action="copy-code"]').trigger('click')
    refuse(new Error('denied'))
    await flushPromises()
    expect(window.prksHoldSettingsClose?.(() => {})).toBe(true)
    expect(ask.mock.calls[0][0].message).toContain('The code for Alice (alice) was not copied')
  })

  it.each([
    ['its answer is lost', () => { throw new TypeError('Failed to fetch') }, 0],
    ['the server fails', () => ({ status: 503, body: {} }), 0],
    ['the server refuses it', () => ({ status: 403, body: { error: 'forbidden' } }), 1],
  ] as [string, () => Answer, number][])('after a second code request, when %s, shows only a code that works', async (_name, second, shown) => {
    let asked = 0
    serve((method, url) => {
      if (method !== 'POST' || !url.endsWith('/setup-code')) return undefined
      return asked++ ? second() : { status: 201, body: { setup_code: CODE, expires_at: '2026-12-17T10:00:00+00:00' } }
    })
    const wrapper = await mountPanel()
    for (let i = 0; i < 2; i += 1) {
      await row(wrapper, 'alice').get('[data-prks-member-action="code"]').trigger('click')
      await flushPromises()
    }
    expect(asked).toBeGreaterThan(1)
    expect(wrapper.findAll('[data-prks-member-code]')).toHaveLength(shown)
  })

  it('says so when a replayed answer carries no code', async () => {
    serve((method, url) => method === 'POST' && url.endsWith('/U-ED/setup-code')
      ? { status: 200, body: { expires_at: '2026-12-17T10:00:00+00:00' } }
      : undefined)
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="code"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-prks-member-code]').exists()).toBe(false)
    expect(wrapper.text()).toContain('A code was issued for Alice (alice), but its answer was lost.')
  })

  it('creates an account with one request key and shows its code', async () => {
    const created = { ...EDITOR, user_id: 'U-NEW', login: 'bob', display_name: 'bob', setup_pending: true,
      setup_code_expires_at: '2026-12-17T10:00:00+00:00' }
    const listed: unknown[] = [OWNER, EDITOR]
    let lost = true
    const handler = serve((method, url) => {
      if (method !== 'POST' || !url.endsWith('/api/members')) return undefined
      if (lost) {
        lost = false
        return { status: 503, body: {} }
      }
      listed.push(created)
      return { status: 201, body: { member: created, setup_code: CODE } }
    }, listed)
    const wrapper = await mountPanel()
    await wrapper.get('#prks-member-login').setValue('bob')
    await wrapper.get('#prks-member-new-role input[value=reader]').setValue()
    await wrapper.get('#prks-members-add').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('PRKS could not change the member.')
    await wrapper.get('#prks-members-add').trigger('submit')
    await flushPromises()
    const posts = calls(handler, 'POST')
    expect(posts.map((call) => call.body)).toEqual([
      { login: 'bob', display_name: null, role: 'reader' },
      { login: 'bob', display_name: null, role: 'reader' },
    ])
    const keys = posts.map((call) => (call.headers as Record<string, string>)['PRKS-Request-Key'])
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(keys[1]).toBe(keys[0])
    expect((wrapper.get('#prks-member-login').element as HTMLInputElement).value).toBe('')
    const shown = row(wrapper, 'bob').get('[role="group"]')
    expect(shown.get('[data-prks-member-code]').text()).toBe(CODE)
    expect(shown.text()).toContain(formatters().dateTime(created.setup_code_expires_at))
  })

  it('proves a passkey when the server asks and sends the same request again', async () => {
    const created = { ...EDITOR, user_id: 'U-NEW', login: 'bob', display_name: 'bob', setup_pending: true,
      setup_code_expires_at: '2026-12-17T10:00:00+00:00' }
    const listed: unknown[] = [OWNER, EDITOR]
    let steppedUp = false
    const getPasskey = vi.fn(async (options: Record<string, unknown>) => ({ id: 'cred', answered: options.challenge }))
    vi.stubGlobal('prksGetPasskey', getPasskey)
    const handler = serve((method, url, body) => {
      if (method === 'POST' && url.endsWith('/api/account/step-up/options')) {
        return { status: 200, body: { passkey: { challenge: 'abc' } } }
      }
      if (method === 'POST' && url.endsWith('/api/account/step-up')) {
        expect(body).toEqual({ credential: { id: 'cred', answered: 'abc' } })
        steppedUp = true
        return { status: 200, body: { step_up_seconds_left: 300 } }
      }
      if (method !== 'POST' || !url.endsWith('/api/members')) return undefined
      if (!steppedUp) return { status: 403, body: { error: 'step_up_required' } }
      listed.push(created)
      return { status: 201, body: { member: created, setup_code: CODE } }
    }, listed)
    const wrapper = await mountPanel()
    await wrapper.get('#prks-member-login').setValue('bob')
    await wrapper.get('#prks-members-add').trigger('submit')
    await flushPromises()
    const posts = calls(handler, 'POST')
    expect(posts.map((call) => call.url)).toEqual([
      '/api/members', '/api/account/step-up/options', '/api/account/step-up', '/api/members',
    ])
    expect(getPasskey).toHaveBeenCalledTimes(1)
    const keys = [posts[0], posts[3]].map((call) => (call.headers as Record<string, string>)['PRKS-Request-Key'])
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(keys[1]).toBe(keys[0])
    expect(row(wrapper, 'bob').get('[data-prks-member-code]').text()).toBe(CODE)
  })

  it('sends a new setup code again with the same request key after the step-up', async () => {
    let steppedUp = false
    vi.stubGlobal('prksGetPasskey', vi.fn(async () => ({ id: 'cred' })))
    const handler = serve((method, url) => {
      if (method === 'POST' && url.endsWith('/api/account/step-up/options')) {
        return { status: 200, body: { passkey: { challenge: 'abc' } } }
      }
      if (method === 'POST' && url.endsWith('/api/account/step-up')) {
        steppedUp = true
        return { status: 200, body: { step_up_seconds_left: 300 } }
      }
      if (method !== 'POST' || !url.endsWith('/setup-code')) return undefined
      if (!steppedUp) return { status: 403, body: { error: 'step_up_required' } }
      return { status: 200, body: { setup_code: CODE, expires_at: '2026-12-17T10:00:00+00:00' } }
    }, [OWNER, EDITOR])
    const wrapper = await mountPanel()
    await row(wrapper, EDITOR.login).get('[data-prks-member-action="code"]').trigger('click')
    await flushPromises()
    const posts = calls(handler, 'POST').filter((call) => call.url.endsWith('/setup-code'))
    expect(posts).toHaveLength(2)
    const keys = posts.map((call) => (call.headers as Record<string, string>)['PRKS-Request-Key'])
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(keys[1]).toBe(keys[0])
  })

  it('changes nothing and says so when the passkey is not used', async () => {
    vi.stubGlobal('prksGetPasskey', vi.fn(async () => { throw new DOMException('stopped', 'NotAllowedError') }))
    vi.stubGlobal('prksPasskeyFailure', () => 'passkey_cancelled')
    const handler = serve((method, url) => {
      if (method === 'POST' && url.endsWith('/api/account/step-up/options')) {
        return { status: 200, body: { passkey: { challenge: 'abc' } } }
      }
      return method === 'PATCH' ? { status: 403, body: { error: 'step_up_required' } } : undefined
    })
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action=role]').trigger('click')
    await row(wrapper, 'alice').get('input[value=reader]').setValue()
    await row(wrapper, 'alice').get('[data-prks-member-action=apply-role]').trigger('click')
    await flushPromises()
    expect(calls(handler, 'PATCH')).toHaveLength(1)
    expect(calls(handler, 'POST').map((call) => call.url)).toEqual(['/api/account/step-up/options'])
    expect(wrapper.text()).toContain('No passkey was used, so nothing changed.')
  })

  it('refuses an empty login before sending', async () => {
    const handler = serve(() => undefined)
    const wrapper = await mountPanel()
    await wrapper.get('#prks-members-add').trigger('submit')
    expect(wrapper.get('#prks-member-login-error').text()).toBe('Enter a login.')
    expect(calls(handler, 'POST')).toEqual([])
  })

  it('asks before removing and shows the server’s refusal', async () => {
    const handler = serve((method) => method === 'DELETE' ? { status: 409, body: { error: 'last_owner' } } : undefined)
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="remove"]').trigger('click')
    expect(calls(handler, 'DELETE')).toEqual([])
    expect(row(wrapper, 'alice').text()).toContain('Remove Alice (alice) from this Library?')
    await row(wrapper, 'alice').get('[data-prks-member-action="confirm"]').trigger('click')
    await flushPromises()
    expect(calls(handler, 'DELETE').map((call) => call.url)).toEqual(['/api/members/U-ED'])
    expect(wrapper.text()).toContain('The Library needs at least one enabled owner.')
  })

  it('keeps role choices local until Apply and drops them on cancel or reopening', async () => {
    const handler = serve(() => undefined)
    const wrapper = await mountPanel()
    const alice = row(wrapper, 'alice')
    await alice.get('[data-prks-member-action=role]').trigger('click')
    expect(alice.get('[data-prks-member-action=apply-role]').attributes('disabled')).toBeDefined()
    await alice.get('input[value=owner]').setValue()
    await alice.get('[data-prks-member-action=cancel]').trigger('click')
    await alice.get('[data-prks-member-action=role]').trigger('click')
    expect((alice.get('input[value=editor]').element as HTMLInputElement).checked).toBe(true)
    settingsOpenCount.value++
    await flushPromises()
    expect(alice.find('[data-prks-member-action=apply-role]').exists()).toBe(false)
    expect(calls(handler, 'PATCH')).toEqual([])
  })

  it('changes a role through PATCH', async () => {
    const handler = serve((method) => method === 'PATCH'
      ? { status: 200, body: { member: { ...EDITOR, role: 'reader' } } } : undefined)
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action=role]').trigger('click')
    await row(wrapper, 'alice').get('input[value=reader]').setValue()
    await row(wrapper, 'alice').get('[data-prks-member-action=apply-role]').trigger('click')
    await flushPromises()
    expect(calls(handler, 'PATCH').map((call) => [call.url, call.body])).toEqual([['/api/members/U-ED', { role: 'reader' }]])
    expect(wrapper.text()).toContain('Alice (alice) is now Reader.')
  })

  it('says why a local testing instance refuses a second owner', async () => {
    serve((method) => method === 'PATCH' ? { status: 409, body: { error: 'one_owner' } } : undefined,
      [OWNER, EDITOR], 'loopback-owner')
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action=role]').trigger('click')
    await row(wrapper, 'alice').get('input[value=owner]').setValue()
    await row(wrapper, 'alice').get('[data-prks-member-action=apply-role]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('A local testing instance has one owner. Choose another role.')
  })

  it('signs out a member’s sessions after the owner’s password and clears it', async () => {
    const handler = serve((method, url) => {
      if (method === 'GET' && url.endsWith('/U-ED/sessions')) {
        return { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00',
          browser: 'Edge', system: 'Windows', trusted: false }] } }
      }
      if (method === 'POST' && url.endsWith('/U-ED/sessions/end')) return { status: 200, body: { ended: 1 } }
      return undefined
    })
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    expect(row(wrapper, 'alice').get('.prks-account-sessions__row').text()).toMatch(/^Edge on WindowsShared deviceSigned in /)
    const form = row(wrapper, 'alice').get('form')
    await form.trigger('submit')
    expect(wrapper.get('#prks-member-sessions-current-error').text()).toBe('Enter your current password.')
    await wrapper.get('#prks-member-sessions-current').setValue('the owner passphrase here')
    await form.trigger('submit')
    await flushPromises()
    expect(calls(handler, 'POST').map((call) => call.body))
      .toEqual([{ current_password: 'the owner passphrase here', all: true }])
    expect((wrapper.get('#prks-member-sessions-current').element as HTMLInputElement).value).toBe('')
    expect(wrapper.text()).toContain('1 session was signed out.')
  })

  it('reads the open member’s sessions again when Settings reopens', async () => {
    const session = { id: 's1', created_at: '2026-12-01T10:00:00+00:00',
      last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }
    let live: unknown[] = []
    const handler = serve((method, url) => (
      method === 'GET' && url.endsWith('/U-ED/sessions') ? { status: 200, body: { sessions: live } } : undefined))
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    expect(row(wrapper, 'alice').text()).toContain('No session is signed in.')
    live = [session]
    settingsOpenCount.value += 1
    await flushPromises()
    expect(calls(handler, 'GET').filter((call) => call.url.endsWith('/U-ED/sessions'))).toHaveLength(2)
    expect(row(wrapper, 'alice').findAll('.prks-account-sessions__row')).toHaveLength(1)
  })

  it('moves keyboard focus from a member-session Retry to the first session once they load', async () => {
    let sessionsUp = false
    serve((method, url) => {
      if (method !== 'GET' || !url.endsWith('/U-ED/sessions')) return undefined
      return sessionsUp
        ? { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }] } }
        : { status: 503, body: {} }
    })
    const wrapper = await mountPanel(true)
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    sessionsUp = true
    const retry = row(wrapper, 'alice').get('[data-prks-member-action="retry"]').element as HTMLButtonElement
    retry.focus()
    retry.click()
    await flushPromises()
    expect(document.activeElement).toBe(row(wrapper, 'alice').get('.prks-account-sessions__row button').element)
  })

  it('moves keyboard focus from the mode Retry to the first member action once the mode loads', async () => {
    let modeUp = false
    serve((method, url) => (method === 'GET' && url.endsWith('/api/session')
      ? (modeUp ? { status: 200, body: { auth_mode: 'session' } } : { status: 503, body: {} })
      : undefined))
    const wrapper = await mountPanel(true)
    modeUp = true
    const retry = wrapper.get('[data-prks-members-mode-retry]').element as HTMLButtonElement
    retry.focus()
    retry.click()
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('#prks-members button').element)
  })

  it('recovers the member sessions control after a failed mode read', async () => {
    let modeUp = false
    serve((method, url) => (method === 'GET' && url.endsWith('/api/session')
      ? (modeUp ? { status: 200, body: { auth_mode: 'session' } } : { status: 503, body: {} })
      : undefined))
    const wrapper = await mountPanel()
    expect(row(wrapper, 'alice').find('[data-prks-member-action="sessions"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('PRKS could not check how this instance signs in')
    modeUp = true
    await wrapper.get('[data-prks-members-mode-retry]').trigger('click')
    await flushPromises()
    expect(row(wrapper, 'alice').find('[data-prks-member-action="sessions"]').exists()).toBe(true)
  })

  it('reads a failed mode again when Settings reopens', async () => {
    let modeUp = false
    serve((method, url) => (method === 'GET' && url.endsWith('/api/session')
      ? (modeUp ? { status: 200, body: { auth_mode: 'session' } } : { status: 503, body: {} })
      : undefined))
    const wrapper = await mountPanel()
    expect(row(wrapper, 'alice').find('[data-prks-member-action="sessions"]').exists()).toBe(false)
    modeUp = true
    settingsOpenCount.value += 1
    await flushPromises()
    expect(row(wrapper, 'alice').find('[data-prks-member-action="sessions"]').exists()).toBe(true)
  })

  it('keeps a sign-out that answers after Settings reopened out of the new opening', async () => {
    let answer: (value: Answer) => void = () => undefined
    serve((method, url) => {
      if (method === 'GET' && url.endsWith('/U-ED/sessions')) {
        return { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }] } }
      }
      return method === 'POST' && url.endsWith('/sessions/end')
        ? new Promise<Answer>((resolve) => { answer = resolve })
        : undefined
    })
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-member-sessions-current').setValue('the owner passphrase here')
    await row(wrapper, 'alice').get('form').trigger('submit')
    await flushPromises()
    settingsOpenCount.value += 1
    await flushPromises()
    await wrapper.get('#prks-member-sessions-current').setValue('typed after reopening')
    answer({ status: 200, body: { ended: 1 } })
    await flushPromises()
    expect((wrapper.get('#prks-member-sessions-current').element as HTMLInputElement).value).toBe('typed after reopening')
    expect(wrapper.text()).not.toContain('1 session was signed out.')
  })

  it('offers no member sessions to a loopback owner', async () => {
    serve(() => undefined, [OWNER, EDITOR], 'loopback-owner')
    const wrapper = await mountPanel()
    expect(row(wrapper, 'alice').find('[data-prks-member-action=role]').exists()).toBe(true)
    expect(row(wrapper, 'alice').find('[data-prks-member-action="sessions"]').exists()).toBe(false)
  })

  it('forgets the owner’s password when Settings reopens', async () => {
    const handler = serve((method, url) => (
      method === 'GET' && url.endsWith('/U-ED/sessions')
        ? { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }] } }
        : undefined))
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-member-sessions-current').setValue('the owner passphrase here')
    settingsOpenCount.value += 1
    await flushPromises()
    expect((wrapper.get('#prks-member-sessions-current').element as HTMLInputElement).value).toBe('')
    await row(wrapper, 'alice').get('form').trigger('submit')
    await flushPromises()
    expect(calls(handler, 'POST')).toEqual([])
  })

  it('forgets the owner’s password when Settings closes', async () => {
    serve((method, url) => (
      method === 'GET' && url.endsWith('/U-ED/sessions')
        ? { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }] } }
        : undefined))
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-member-sessions-current').setValue('the owner passphrase here')
    dialogsClosed()
    await flushPromises()
    expect((wrapper.get('#prks-member-sessions-current').element as HTMLInputElement).value).toBe('')
  })

  it.each([
    ['closed', () => { dialogsClosed() }],
    ['reopened', () => { settingsOpenCount.value += 1 }],
  ])('shows no code that answers after Settings %s, for a new code or a new account', async (_when, change) => {
    const created = { ...EDITOR, user_id: 'U-NEW', login: 'bob', display_name: 'bob', setup_pending: true }
    let answer: (value: Answer) => void = () => undefined
    serve((method, url) => method === 'POST' && (url.endsWith('/setup-code') || url.endsWith('/api/members'))
      ? new Promise<Answer>((resolve) => { answer = resolve })
      : undefined)
    const wrapper = await mountPanel()
    const steps: Array<[() => Promise<void>, Answer, string]> = [
      [() => row(wrapper, 'alice').get('[data-prks-member-action="code"]').trigger('click'),
        { status: 201, body: { setup_code: CODE, expires_at: '2026-12-17T10:00:00+00:00' } },
        'A code was issued for Alice (alice), but its answer was lost.'],
      [async () => {
        await wrapper.get('#prks-member-login').setValue('bob')
        await wrapper.get('#prks-members-add').trigger('submit')
      }, { status: 201, body: { member: created, setup_code: CODE } }, 'bob was added.'],
    ]
    for (const [start, reply, said] of steps) {
      await start()
      await flushPromises()
      change()
      await flushPromises()
      answer(reply)
      await flushPromises()
      expect(wrapper.find('[data-prks-member-code]').exists()).toBe(false)
      expect(wrapper.text()).toContain(said)
    }
  })

  it('keeps the add form as sent while the account is created', async () => {
    let answer: (value: Answer) => void = () => undefined
    serve((method, url) => method === 'POST' && url.endsWith('/api/members')
      ? new Promise<Answer>((resolve) => { answer = resolve })
      : undefined)
    const wrapper = await mountPanel()
    await wrapper.get('#prks-member-login').setValue('bob')
    await wrapper.get('#prks-members-add').trigger('submit')
    await flushPromises()
    for (const id of ['#prks-member-login', '#prks-member-name', '#prks-member-new-role input']) {
      expect((wrapper.get(id).element as HTMLInputElement).disabled).toBe(true)
    }
    answer({ status: 409, body: { error: 'login_taken' } })
    await flushPromises()
    expect((wrapper.get('#prks-member-login').element as HTMLInputElement).disabled).toBe(false)
    expect((wrapper.get('#prks-member-login').element as HTMLInputElement).value).toBe('bob')
  })

  it('keeps the sessions panel on its member until the sign-out answers', async () => {
    const reader = { ...EDITOR, user_id: 'U-RD', login: 'carol', display_name: 'Carol', role: 'reader' }
    let answer: (value: Answer) => void = () => undefined
    serve((method, url) => {
      if (method === 'GET' && url.includes('/sessions')) {
        return { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }] } }
      }
      if (method === 'POST' && url.endsWith('/U-ED/sessions/end')) {
        return new Promise<Answer>((resolve) => { answer = resolve })
      }
      return undefined
    }, [OWNER, EDITOR, reader])
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-member-sessions-current').setValue('the owner passphrase here')
    await row(wrapper, 'alice').get('form').trigger('submit')
    await flushPromises()
    const other = row(wrapper, 'carol').get('[data-prks-member-action="sessions"]')
    expect((other.element as HTMLButtonElement).disabled).toBe(true)
    answer({ status: 200, body: { ended: 1 } })
    await flushPromises()
    expect(row(wrapper, 'alice').text()).toContain('1 session was signed out.')
    expect((other.element as HTMLButtonElement).disabled).toBe(false)
  })

  it('tells a non-owner that only the owner manages members', async () => {
    serve((method, url) => method === 'GET' && url.endsWith('/api/members')
      ? { status: 403, body: { error: 'forbidden' } } : undefined)
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('Only the Library owner manages members.')
    expect(wrapper.find('#prks-members-add').exists()).toBe(false)
    expect(wrapper.find('[data-prks-members-retry]').exists()).toBe(false)
  })

  it('offers another try when the member list could not be read', async () => {
    let fail = true
    serve((method, url) => {
      if (method === 'GET' && url.endsWith('/api/members') && fail) return { status: 503, body: { error: 'unavailable' } }
      return undefined
    })
    const wrapper = await mountPanel()
    fail = false
    await wrapper.get('[data-prks-members-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-prks-member="alice"]').exists()).toBe(true)
  })

  it('says a member is gone, not a session, and reads the list again', async () => {
    let removed = false
    const handler = serve((method, url) => {
      if (method === 'GET' && url.endsWith('/U-ED/sessions')) {
        return { status: 200, body: { sessions: [{ id: 's1', created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-02T10:00:00+00:00', expires_at: '2026-12-09T10:00:00+00:00' }] } }
      }
      if (method === 'POST' && url.endsWith('/U-ED/sessions/end')) {
        removed = true
        return { status: 404, body: { error: 'not_found' } }
      }
      if (method === 'GET' && url.endsWith('/api/members') && removed) return { status: 200, body: { members: [OWNER] } }
      return undefined
    })
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action="sessions"]').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-member-sessions-current').setValue('the owner passphrase here')
    const reads = calls(handler, 'GET').filter((call) => call.url.endsWith('/api/members')).length
    await row(wrapper, 'alice').get('form').trigger('submit')
    await flushPromises()
    expect(calls(handler, 'GET').filter((call) => call.url.endsWith('/api/members')).length).toBe(reads + 1)
    expect(wrapper.find('[data-prks-member="alice"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('This member no longer exists. The list was read again.')
  })

  it('says a change that kept meeting new sessions changed nothing', async () => {
    serve((method, url) => method === 'PATCH' && url.endsWith('/U-ED')
      ? { status: 409, body: { error: 'membership_changed' } } : undefined)
    const wrapper = await mountPanel()
    await row(wrapper, 'alice').get('[data-prks-member-action=role]').trigger('click')
    await row(wrapper, 'alice').get('input[value=reader]').setValue()
    await row(wrapper, 'alice').get('[data-prks-member-action=apply-role]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Nothing was changed. Try again.')
  })
})
