import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dialogsClosed } from '../../modal/dialogs'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, resetSettingsNavigationForTests, settingsOpenCount } from './navigation'
import SettingsAccount from './SettingsAccount.vue'
import { settingsPanelHost } from './test-support/panel'

const SESSION = { auth_mode: 'session' }
const CURRENT = 'the current long passphrase'
const NEXT = 'a fresh and long passphrase'

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

type Answer = { status: number; body: unknown }

const CHANGED_NOTICE = {
  kind: 'password_changed', count: 1, first_at: '2026-12-17T09:00:00+00:00', last_at: '2026-12-17T09:00:00+00:00',
  version: 3,
}

function answers(change: Answer, session: unknown = SESSION): ReturnType<typeof vi.fn> {
  let changed = false
  const fetchMock = vi.fn(async (url: string) => {
    const path = String(url)
    if (path.endsWith('/api/account/password')) changed = true
    const { status, body } = path.endsWith('/api/session')
      ? { status: 200, body: session }
      : path.endsWith('/api/account/sessions')
        ? { status: 200, body: { sessions: [] } }
        : path.endsWith('/api/account/notices')
          ? { status: 200, body: { notices: changed && change.status === 200 ? [CHANGED_NOTICE] : [] } }
          : change
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function mountPanel(attach = false): Promise<VueWrapper> {
  activateSettingsCategory('account')
  const wrapper = mount(SettingsAccount, {
    attachTo: attach ? settingsPanelHost() : undefined,
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

async function fill(wrapper: VueWrapper, current = CURRENT, next = NEXT, again = next): Promise<void> {
  await wrapper.get('#prks-account-current').setValue(current)
  await wrapper.get('#prks-account-new').setValue(next)
  await wrapper.get('#prks-account-again').setValue(again)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
}

function sentBodies(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/api/account/password'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
}

/**
 * A server whose notices reads from before a change wait for the returned release (or their abort). A
 * password change or new recovery codes write the matching notice.
 */
function holdFirstNoticesRead(): () => void {
  let written: unknown[] = []
  let releaseFirst: () => void = () => {}
  const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve })
  const notice = (kind: string) => ({ ...CHANGED_NOTICE, kind })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), location.origin).pathname
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
    if (path === '/api/session') return json(SESSION)
    if (path === '/api/account/sessions') return json({ sessions: [] })
    if (path === '/api/account/notices') {
      const before = written
      if (before.length === 0) {
        await Promise.race([firstHeld, new Promise((_, reject) => init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))))])
      }
      return json({ notices: before })
    }
    if (path === '/api/account/password') {
      written = [notice('password_changed')]
      return json({ changed: true })
    }
    if (path === '/api/account/recovery-codes') {
      written = [notice('recovery_codes_replaced')]
      return json({ recovery_codes: ['aaaa-bbbb'], recovery_codes_set: 'y', login: 'ada' })
    }
    return json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: 'x', step_up_seconds_left: 300 })
  }))
  return releaseFirst
}

describe('SettingsAccount', () => {
  it('can retry a failed account load in place', async () => {
    answers({ status: 200, body: {} }, {})
    const wrapper = await mountPanel()
    answers({ status: 200, body: {} })
    await wrapper.get('#prks-account-retry').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-account-current').exists()).toBe(true)
  })

  it('moves keyboard focus from Retry to the password form once the account loads', async () => {
    answers({ status: 200, body: {} }, {})
    const wrapper = await mountPanel(true)
    answers({ status: 200, body: {} })
    const retry = wrapper.get('#prks-account-retry').element as HTMLButtonElement
    retry.focus()
    retry.click()
    await flushPromises()
    expect(document.activeElement?.id).toBe('prks-account-current')
  })

  it('clears on close and ignores a late password change in the next opening', async () => {
    const fetchMock = answers({ status: 200, body: { changed: true } })
    const wrapper = await mountPanel()
    let release!: (value: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    await fill(wrapper)
    dialogsClosed()
    await flushPromises()
    for (const suffix of ['current', 'new', 'again']) {
      expect((wrapper.get('#prks-account-' + suffix).element as HTMLInputElement).value).toBe('')
    }
    settingsOpenCount.value++
    await flushPromises()
    await wrapper.get('#prks-account-current').setValue('another value')
    release(new Response(JSON.stringify({ changed: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect((wrapper.get('#prks-account-current').element as HTMLInputElement).value).toBe('another value')
    expect(wrapper.text()).not.toContain('Password changed.')
  })

  it('reads nothing until the Account category opens', async () => {
    const fetchMock = answers({ status: 200, body: { changed: true } })
    mount(SettingsAccount, { global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] } })
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('changes the password and clears every field', async () => {
    const fetchMock = answers({ status: 200, body: { changed: true } })
    const wrapper = await mountPanel()
    expect(wrapper.get('#prks-account-current').attributes('autocomplete')).toBe('current-password')
    expect(wrapper.get('#prks-account-new').attributes('autocomplete')).toBe('new-password')
    await fill(wrapper)
    expect(sentBodies(fetchMock)).toEqual([{ current_password: CURRENT, new_password: NEXT }])
    expect(wrapper.text()).toContain('Password changed. Other browsers and devices are signed out.')
    for (const id of ['#prks-account-current', '#prks-account-new', '#prks-account-again']) {
      expect((wrapper.get(id).element as HTMLInputElement).value).toBe('')
    }
  })

  it('reloads the session list after a change', async () => {
    const fetchMock = answers({ status: 200, body: { changed: true } })
    const wrapper = await mountPanel()
    const listed = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/account/sessions')).length
    const before = listed()
    expect(before).toBeGreaterThan(0)
    await fill(wrapper)
    expect(listed()).toBe(before + 1)
  })

  it('shows the notice of the change without reopening Settings', async () => {
    answers({ status: 200, body: { changed: true } })
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('No security notices.')
    await fill(wrapper)
    expect(wrapper.findAll('#prks-account-notices li').map((row) => row.attributes('data-notice-kind')))
      .toEqual(['password_changed'])
  })

  it('reads the notices again when a read from before the change answers after it', async () => {
    const releaseFirst = holdFirstNoticesRead()
    const wrapper = await mountPanel()
    await fill(wrapper)
    releaseFirst()
    await flushPromises()
    expect(wrapper.findAll('#prks-account-notices li').map((row) => row.attributes('data-notice-kind')))
      .toEqual(['password_changed'])
  })

  it('reads the notices again when a read from before new recovery codes answers after them', async () => {
    const releaseFirst = holdFirstNoticesRead()
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    releaseFirst()
    await flushPromises()
    expect(wrapper.findAll('#prks-account-notices li').map((row) => row.attributes('data-notice-kind')))
      .toEqual(['recovery_codes_replaced'])
  })

  it('checks the fields before sending', async () => {
    const fetchMock = answers({ status: 200, body: { changed: true } })
    const wrapper = await mountPanel()
    await fill(wrapper, '', 'too short', 'too short')
    expect(wrapper.get('#prks-account-current-error').text()).toBe('Enter your current password.')
    expect(wrapper.get('#prks-account-new-error').text()).toBe('Use at least 15 characters.')
    await fill(wrapper, CURRENT, NEXT, `${NEXT}!`)
    expect(wrapper.get('#prks-account-again-error').text()).toBe('The two new passwords differ.')
    expect(sentBodies(fetchMock)).toEqual([])
  })

  it.each([
    [{ status: 403, body: { error: 'current_password_invalid' } }, '#prks-account-current-error', 'The current password is wrong.'],
    [{ status: 400, body: { error: 'password_refused', reason: 'password_common' } }, '#prks-account-new-error',
      'This password is on a list of breached passwords. Choose another.'],
    [{ status: 400, body: { error: 'password_refused', reason: 'password_context' } }, '#prks-account-new-error',
      'This password is too close to the login, a name or PRKS. Choose another.'],
    [{ status: 400, body: { error: 'password_refused', reason: 'password_unchanged' } }, '#prks-account-new-error',
      'This is your current password. Choose a new one.'],
  ])('shows a refusal by its field', async (change, field, message) => {
    answers(change)
    const wrapper = await mountPanel()
    await fill(wrapper)
    expect(wrapper.get(field).text()).toBe(message)
    expect(wrapper.text()).not.toContain('Password changed')
  })

  it('says when there is no password to change', async () => {
    const fetchMock = answers({ status: 200, body: { changed: true } }, { auth_mode: 'loopback-owner' })
    const wrapper = await mountPanel()
    expect(wrapper.find('#prks-account-loopback').exists()).toBe(true)
    expect(wrapper.find('form').exists()).toBe(false)
    expect(sentBodies(fetchMock)).toEqual([])
  })

  it.each([
    ['answers', () => new Response(JSON.stringify({ removed: true }), { status: 200 })],
    ['loses its answer', () => { throw new TypeError('Failed to fetch') }],
  ])('reads the sessions again after a passkey removal that %s', async (_case, reply) => {
    const time = '2026-12-01T10:00:00+00:00'
    const row = (id: string, current: boolean) => ({ id, created_at: time, last_used_at: time, expires_at: time, current })
    let removed = false
    const key = (id: string, name: string) => ({ id, name, created_at: time, last_used_at: null })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(String(url), location.origin).pathname
      if (init?.method === 'DELETE') {
        removed = true
        return reply()
      }
      const body = path === '/api/session' ? SESSION
        : path === '/api/account/sessions'
          // Another device signed in while Account stayed open.
          ? { sessions: removed ? [row('aaaa', true), row('bbbb', false)] : [row('aaaa', true)] }
          : { passkeys: [key('k1', 'Laptop'), key('k2', 'Phone')], recovery_codes_left: 10,
              recovery_codes_set: 'set', step_up_seconds_left: 300 }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    expect(wrapper.find('#prks-account-sessions-form').exists()).toBe(false)
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-remove-confirm-k1').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-account-sessions-form').exists()).toBe(true)
  })
})
