import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, resetSettingsNavigationForTests, settingsOpenCount } from './navigation'
import SettingsAccountPasskeys from './SettingsAccountPasskeys.vue'

const KEY_A = { id: 'aaaa', name: 'Laptop', created_at: '2026-12-01T10:00:00+00:00', last_used_at: null }
const KEY_B = { id: 'bbbb', name: 'Phone', created_at: '2026-12-02T10:00:00+00:00',
  last_used_at: '2026-12-10T10:00:00+00:00' }
const CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKMN-PQRS-TVWX-YZ${String(i).padStart(2, '0')}`)

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
  delete window.prksGetPasskey
  delete window.prksCreatePasskey
  delete window.prksPasskeyFailure
})

type Route = (init: RequestInit | undefined) => { status: number; body: unknown }

function server(routes: Record<string, Route | Route[]>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${new URL(String(url), location.origin).pathname}`
    const route = routes[key]
    const next = Array.isArray(route) ? route.shift() : route
    const { status, body } = next ? next(init) : { status: 404, body: { error: 'not_found' } }
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function sent(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([url, init]) =>
    `${(init as RequestInit | undefined)?.method ?? 'GET'} ${new URL(String(url), location.origin).pathname}`)
}

const SET = '0b3c1c3e-4b7f-4c46-9a43-1d1c1f2e3a4b'
const list = (keys: unknown[], left = 10, stepUpLeft = 0): Route => () => ({
  status: 200,
  body: { passkeys: keys, recovery_codes_left: left, recovery_codes_set: left ? SET : null,
    step_up_seconds_left: stepUpLeft },
})
const ok = (body: unknown): Route => () => ({ status: 200, body })
const stepUpNeeded: Route = () => ({ status: 403, body: { error: 'step_up_required' } })

async function mountPanel(): Promise<VueWrapper> {
  activateSettingsCategory('account')
  const wrapper = mount(SettingsAccountPasskeys, {
    attachTo: document.body,
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

describe('SettingsAccountPasskeys', () => {
  it('lists the passkeys and keeps the last one from removal', async () => {
    server({ 'GET /api/account/passkeys': list([KEY_A], 3) })
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('#prks-account-passkeys li')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('Laptop')
    expect(rows[0].text()).toContain('Last used never')
    const remove = rows[0].findAll('button').find((button) => button.text() === 'Remove')
    expect(remove?.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Add another passkey before you remove this one')
    expect(wrapper.get('#prks-recovery-codes-left').text()).toContain('3 unused recovery codes left')
  })

  it('steps up with a passkey when the server asks, then removes after the in-row confirmation', async () => {
    const getPasskey = vi.fn(async () => ({ id: 'x', rawId: 'x', type: 'public-key' }))
    window.prksGetPasskey = getPasskey
    const fetchMock = server({
      'GET /api/account/passkeys': [list([KEY_A, KEY_B]), list([KEY_B])],
      'DELETE /api/account/passkeys/aaaa': [stepUpNeeded, ok({ removed: true })],
      'POST /api/account/step-up/options': ok({ passkey: { challenge: 'c', rpId: 'localhost' } }),
      'POST /api/account/step-up': ok({ step_up_seconds_left: 300 }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    expect(wrapper.text()).toContain('Laptop will no longer sign in.')
    const confirm = wrapper.findAll('button').find((button) => button.text() === 'Remove' && button.classes().join(' ').includes('danger'))
    await confirm?.trigger('click')
    await flushPromises()
    expect(getPasskey).toHaveBeenCalledWith({ challenge: 'c', rpId: 'localhost' })
    expect(sent(fetchMock)).toEqual([
      'GET /api/account/passkeys', 'DELETE /api/account/passkeys/aaaa', 'POST /api/account/step-up/options',
      'POST /api/account/step-up', 'DELETE /api/account/passkeys/aaaa', 'GET /api/account/passkeys',
    ])
    expect(wrapper.text()).toContain('Laptop was removed. To end the sessions it may have signed in, sign out the other sessions below.')
  })

  it('changes nothing when the person cancels the step-up passkey', async () => {
    window.prksGetPasskey = vi.fn(async () => { throw new DOMException('no', 'NotAllowedError') })
    window.prksPasskeyFailure = () => 'passkey_cancelled'
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A, KEY_B]),
      'POST /api/account/recovery-codes': stepUpNeeded,
      'POST /api/account/step-up/options': ok({ passkey: { challenge: 'c', rpId: 'localhost' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('No passkey was used, so nothing changed.')
    expect(sent(fetchMock)).not.toContain('POST /api/account/step-up')
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
  })

  it('shows new recovery codes once and forgets them when Settings reopens', async () => {
    server({
      'GET /api/account/passkeys': list([KEY_A]),
      'POST /api/account/recovery-codes': ok({ recovery_codes: CODES }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    expect(wrapper.text()).toContain('Every earlier recovery code stops working.')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    const shown = wrapper.get('#prks-account-recovery-codes')
    expect(shown.attributes('translate')).toBe('no')
    expect(shown.findAll('li').map((item) => item.text())).toEqual(CODES)
    settingsOpenCount.value += 1
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
  })

  it('names the set it replaces and says so when another request replaced it first', async () => {
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A]),
      'POST /api/account/recovery-codes': () => ({ status: 409, body: { error: 'recovery_codes_changed' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/account/recovery-codes'))
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({ replaces: SET })
    expect(wrapper.text()).toContain('Your recovery codes were replaced after this page read them')
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
  })

  it.each([
    ['the connection drops', () => { throw new TypeError('Failed to fetch') }],
    ['a gateway answers', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['the answer is not readable', () => new Response('{"recovery', { status: 200 })],
  ])('warns that the earlier codes may have stopped working when %s after the replacement was sent', async (_case, reply) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') return reply()
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('PRKS did not confirm the new recovery codes. Your earlier codes may no longer work.')
    expect(wrapper.text()).not.toContain('The change could not be made')
  })

  it('locks the other controls while a change waits for its answer', async () => {
    let answer: (response: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => { answer = resolve })
      }
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    for (const selector of ['#prks-recovery-codes-cancel', '#prks-passkey-new-name', '#prks-passkey-add',
      '[aria-label="Rename Laptop"]', '[aria-label="Remove Phone"]']) {
      expect(wrapper.get(selector).attributes('disabled'), selector).toBeDefined()
    }
    answer(new Response(JSON.stringify({ recovery_codes: CODES }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.get('#prks-account-recovery-codes').findAll('li')).toHaveLength(10)
    expect(wrapper.get('#prks-passkey-new-name').attributes('disabled')).toBeUndefined()
  })

  it('shows no recovery codes that answer after Settings reopened', async () => {
    let answer: (response: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => { answer = resolve })
      }
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    settingsOpenCount.value += 1
    await flushPromises()
    answer(new Response(JSON.stringify({ recovery_codes: CODES }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('New recovery codes were made.')
  })

  it('keeps keyboard focus on the control that takes the place of the one used', async () => {
    server({
      'GET /api/account/passkeys': list([KEY_A, KEY_B]),
      'POST /api/account/recovery-codes': ok({ recovery_codes: CODES }),
    })
    const wrapper = await mountPanel()
    const focused = () => document.activeElement?.id
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-passkey-remove-confirm-aaaa')
    await wrapper.get('[data-passkey-id="aaaa"]').findAll('button').at(-1)?.trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-passkey-remove-aaaa')
    await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-passkey-name-aaaa')
    await wrapper.get('[data-passkey-id="aaaa"]').findAll('button').at(-1)?.trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-passkey-rename-aaaa')
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-recovery-codes-confirm')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-recovery-codes-saved')
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    await flushPromises()
    expect(focused()).toBe('prks-recovery-codes-new')
  })

  it('adds a passkey with the name and renames one without a step-up', async () => {
    const created = { id: 'n', rawId: 'n', type: 'public-key' }
    window.prksCreatePasskey = vi.fn(async () => created)
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A], 10, 300),
      'POST /api/account/passkeys/options': ok({ passkey: { challenge: 'c' } }),
      'POST /api/account/passkeys': ok({ ...KEY_B, id: 'cccc', name: 'Security key' }),
      'PATCH /api/account/passkeys/aaaa': ok({ ...KEY_A, name: 'Desk' }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-passkey-new-name').setValue('  Security key ')
    await wrapper.get('#prks-passkey-add-form').trigger('submit')
    await flushPromises()
    const add = fetchMock.mock.calls.find(([url, init]) =>
      String(url).endsWith('/api/account/passkeys') && (init as RequestInit).method === 'POST')
    expect(JSON.parse(String((add?.[1] as RequestInit).body))).toEqual({ credential: created, name: 'Security key' })
    expect(wrapper.text()).toContain('Security key was added.')
    await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-name-aaaa').setValue('Desk')
    await wrapper.get('#prks-passkey-name-aaaa').element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(sent(fetchMock)).toContain('PATCH /api/account/passkeys/aaaa')
    expect(sent(fetchMock)).not.toContain('POST /api/account/step-up/options')
  })

  it('proves a passkey before the browser prompt and starts over when the step-up runs out during it', async () => {
    const getPasskey = vi.fn(async () => ({ id: 'x', rawId: 'x', type: 'public-key' }))
    window.prksGetPasskey = getPasskey
    const createPasskey = vi.fn(async () => ({ id: 'n', rawId: 'n', type: 'public-key' }))
    window.prksCreatePasskey = createPasskey
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A], 10, 30),
      'POST /api/account/step-up/options': ok({ passkey: { challenge: 's' } }),
      'POST /api/account/step-up': ok({ step_up_seconds_left: 300 }),
      'POST /api/account/passkeys/options': ok({ passkey: { challenge: 'c' } }),
      'POST /api/account/passkeys': [stepUpNeeded, ok({ ...KEY_B, id: 'cccc', name: 'Key' })],
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-passkey-add-form').trigger('submit')
    await flushPromises()
    expect(sent(fetchMock).filter((call) => call.startsWith('POST'))).toEqual([
      'POST /api/account/step-up/options', 'POST /api/account/step-up',
      'POST /api/account/passkeys/options', 'POST /api/account/passkeys',
      'POST /api/account/step-up/options', 'POST /api/account/step-up',
      'POST /api/account/passkeys/options', 'POST /api/account/passkeys',
    ])
    expect(getPasskey).toHaveBeenCalledTimes(2)
    expect(createPasskey).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('Key was added.')
  })

  it('says so when this authenticator already holds one of the account’s passkeys', async () => {
    window.prksCreatePasskey = vi.fn(async () => { throw new DOMException('excluded', 'InvalidStateError') })
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A], 10, 300),
      'POST /api/account/passkeys/options': ok({ passkey: { challenge: 'c' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-passkey-add-form').trigger('submit')
    await flushPromises()
    expect(sent(fetchMock)).not.toContain('POST /api/account/passkeys')
    expect(wrapper.text()).toContain('This device or security key already holds a passkey for this account.')
  })
})
