import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, resetSettingsNavigationForTests, settingsCloseCount, settingsOpenCount } from './navigation'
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
const NEW_SET = '5d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6'
const list = (keys: unknown[], left = 10, stepUpLeft = 0): Route => () => ({
  status: 200,
  body: { passkeys: keys, recovery_codes_left: left, recovery_codes_set: left ? SET : null,
    step_up_seconds_left: stepUpLeft },
})
const ok = (body: unknown): Route => () => ({ status: 200, body })
/** A list and a replacement that share one current set, as the server keeps it. */
function codesRoutes(keys: unknown[]): Record<string, Route> {
  let set = SET
  return {
    'GET /api/account/passkeys': () => ({ status: 200, body: { passkeys: keys, recovery_codes_left: 10,
      recovery_codes_set: set, step_up_seconds_left: 300 } }),
    'POST /api/account/recovery-codes': () => {
      set = NEW_SET
      return { status: 200, body: { recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' } }
    },
  }
}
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
    expect(getPasskey).toHaveBeenCalledWith({ challenge: 'c', rpId: 'localhost' }, undefined)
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

  it('saves the codes on screen for the account the server names, then forgets them when Settings closes', async () => {
    server(codesRoutes([KEY_A]))
    const copy = vi.fn(async () => {})
    const download = vi.fn()
    const print = vi.fn()
    const forgetPrinted = vi.fn()
    vi.stubGlobal('prksCopyRecoveryCodes', copy)
    vi.stubGlobal('prksDownloadRecoveryCodes', download)
    vi.stubGlobal('prksPrintRecoveryCodes', print)
    vi.stubGlobal('prksForgetPrintedRecoveryCodes', forgetPrinted)
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-download').trigger('click')
    expect(download).toHaveBeenCalledWith(CODES, 'ada')
    await wrapper.get('#prks-recovery-codes-print').trigger('click')
    expect(print).toHaveBeenCalledWith(CODES, 'ada')
    const status = wrapper.get('#prks-recovery-codes-status')
    await wrapper.get('#prks-recovery-codes-copy').trigger('click')
    await flushPromises()
    expect(copy).toHaveBeenCalledWith(CODES)
    expect(status.text()).toBe('The codes were copied.')
    copy.mockRejectedValueOnce(new Error('denied'))
    await wrapper.get('#prks-recovery-codes-copy').trigger('click')
    await flushPromises()
    expect(status.text()).toContain('PRKS could not copy the codes.')
    forgetPrinted.mockClear()
    settingsCloseCount.value += 1
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(forgetPrinted).toHaveBeenCalled()
  })

  it('shows new recovery codes once and forgets them when Settings reopens', async () => {
    server({
      ...codesRoutes([KEY_A]),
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
    let answered = false
    let answer: (response: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => { answer = resolve })
      }
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10,
        recovery_codes_set: answered ? NEW_SET : SET, step_up_seconds_left: 300 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    for (const selector of ['#prks-recovery-codes-cancel', '#prks-passkey-new-name', '#prks-passkey-add',
      '[aria-label="Rename Laptop"]', '[aria-label="Remove Phone"]']) {
      expect(wrapper.get(selector).attributes('disabled'), selector).toBeDefined()
    }
    answered = true
    answer(new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }),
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
    answer(new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('New recovery codes were made.')
  })

  it('keeps keyboard focus on the control that takes the place of the one used', async () => {
    server({
      ...codesRoutes([KEY_A, KEY_B]),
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
    const body = (path: string) => JSON.parse(String((fetchMock.mock.calls.find(([url, init]) =>
      String(url).endsWith(path) && (init as RequestInit).method === 'POST')?.[1] as RequestInit).body)) as unknown
    expect(body('/api/account/passkeys/options')).toEqual({ name: 'Security key' })
    expect(body('/api/account/passkeys')).toEqual({ credential: created, name: 'Security key' })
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

  it.each([
    ['cannot present an earlier passkey', ok({ passkey: { challenge: 's' } })],
    ['signed in with a recovery code and has no passkey left', () => ({ status: 409, body: { error: 'no_passkey' } })],
  ])('adds a passkey in minute four on the step-up that still holds when the person %s', async (_case, options) => {
    window.prksGetPasskey = vi.fn(async () => { throw new DOMException('none', 'NotAllowedError') })
    window.prksPasskeyFailure = () => 'passkey_cancelled'
    const createPasskey = vi.fn(async () => ({ id: 'n', rawId: 'n', type: 'public-key' }))
    window.prksCreatePasskey = createPasskey
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A], 10, 60),
      'POST /api/account/step-up/options': options,
      'POST /api/account/passkeys/options': ok({ passkey: { challenge: 'c' } }),
      'POST /api/account/passkeys': ok({ ...KEY_B, id: 'cccc', name: 'Key' }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-passkey-add-form').trigger('submit')
    await flushPromises()
    expect(sent(fetchMock)).toContain('POST /api/account/step-up/options')
    expect(sent(fetchMock)).not.toContain('POST /api/account/step-up')
    expect(createPasskey).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('Key was added.')
  })

  it('adds no passkey when the step-up ran out and the person proves none', async () => {
    window.prksGetPasskey = vi.fn(async () => { throw new DOMException('none', 'NotAllowedError') })
    window.prksPasskeyFailure = () => 'passkey_cancelled'
    const createPasskey = vi.fn()
    window.prksCreatePasskey = createPasskey
    const fetchMock = server({
      'GET /api/account/passkeys': list([KEY_A], 10, 0),
      'POST /api/account/step-up/options': ok({ passkey: { challenge: 's' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-passkey-add-form').trigger('submit')
    await flushPromises()
    expect(createPasskey).not.toHaveBeenCalled()
    expect(sent(fetchMock)).not.toContain('POST /api/account/passkeys/options')
    expect(wrapper.text()).toContain('No passkey was used, so nothing changed.')
  })

  it('refuses a name before the browser asks the authenticator', async () => {
    const createPasskey = vi.fn()
    window.prksCreatePasskey = createPasskey
    server({
      'GET /api/account/passkeys': list([KEY_A], 10, 300),
      'POST /api/account/passkeys/options': () => ({ status: 400, body: { error: 'invalid_name' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-passkey-new-name').setValue('Desk\u00a0key')
    await wrapper.get('#prks-passkey-add-form').trigger('submit')
    await flushPromises()
    expect(createPasskey).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Tabs, line breaks and special spaces are not allowed.')
  })

  it.each([
    ['add', 'POST /api/account/passkeys', 'PRKS did not confirm whether the passkey was added.'],
    ['rename', 'PATCH /api/account/passkeys/aaaa', 'PRKS did not confirm the new name.'],
    ['remove', 'DELETE /api/account/passkeys/aaaa', 'PRKS did not confirm whether the passkey was removed.'],
  ])('asks to check the list when the answer to %s is lost', async (change, route, message) => {
    window.prksCreatePasskey = vi.fn(async () => ({ id: 'n', rawId: 'n', type: 'public-key' }))
    const reads: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? 'GET'} ${new URL(String(url), location.origin).pathname}`
      if (key === route) throw new TypeError('Failed to fetch')
      if (key === 'POST /api/account/passkeys/options') {
        return new Response(JSON.stringify({ passkey: { challenge: 'c' } }), { status: 200 })
      }
      reads.push(reads.length)
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    const before = reads.length
    if (change === 'add') {
      await wrapper.get('#prks-passkey-add-form').trigger('submit')
    } else if (change === 'rename') {
      await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
      await wrapper.get('#prks-passkey-name-aaaa').setValue('Desk')
      await wrapper.get('#prks-passkey-name-aaaa').element.closest('form')?.dispatchEvent(new Event('submit'))
    } else {
      await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
      await wrapper.get('#prks-passkey-remove-confirm-aaaa').trigger('click')
    }
    await flushPromises()
    expect(wrapper.text()).toContain(message)
    expect(wrapper.text()).toContain('Check the list before you')
    expect(wrapper.text()).not.toContain('The change could not be made')
    expect(reads.length).toBeGreaterThan(before)
  })

  it('discards the codes on screen when a later read shows another set replaced them', async () => {
    const replaced = ok({ passkeys: [KEY_A], recovery_codes_left: 10,
      recovery_codes_set: '9e8d7c6b-5a49-4382-a716-151413121110', step_up_seconds_left: 300 })
    server({
      'GET /api/account/passkeys': [list([KEY_A]), ok({ passkeys: [KEY_A], recovery_codes_left: 10,
        recovery_codes_set: NEW_SET, step_up_seconds_left: 300 }), replaced, replaced],
      'POST /api/account/recovery-codes': ok({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.get('#prks-account-recovery-codes').findAll('li')).toHaveLength(10)
    expect(document.activeElement?.id).toBe('prks-recovery-codes-saved')
    activateSettingsCategory('general')
    await flushPromises()
    activateSettingsCategory('account')
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(wrapper.text()).toContain('These recovery codes were replaced in another tab or window')
    expect(document.activeElement?.id).toBe('prks-recovery-codes-new')
  })

  it('returns focus to Rename after a saved name', async () => {
    server({
      'GET /api/account/passkeys': list([KEY_A, KEY_B]),
      'PATCH /api/account/passkeys/aaaa': ok({ ...KEY_A, name: 'Desk' }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-name-aaaa').setValue('Desk')
    await wrapper.get('#prks-passkey-name-aaaa').element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(wrapper.text()).toContain('Renamed to Desk.')
    expect(document.activeElement?.id).toBe('prks-passkey-rename-aaaa')
  })

  it.each([
    ['a truncated answer', '{"remo'],
    ['an HTML page', '<html>ok</html>'],
    ['an answer that says nothing was removed', '{"removed":false}'],
  ])('does not report a removal on %s', async (_case, text) => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Response(text, { status: 200 })
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-remove-confirm-aaaa').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('PRKS did not confirm whether the passkey was removed.')
    expect(wrapper.text()).not.toContain('Laptop was removed')
  })

  it('discards codes whose delayed answer arrives after another tab replaced them', async () => {
    let answer: (response: Response) => void = () => undefined
    let current = SET
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => { answer = resolve })
      }
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: current,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    // This tab's replacement made NEW_SET; another tab replaced it before this answer arrived.
    current = '9e8d7c6b-5a49-4382-a716-151413121110'
    activateSettingsCategory('general')
    await flushPromises()
    activateSettingsCategory('account')
    await flushPromises()
    answer(new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(wrapper.text()).toContain('These recovery codes were replaced in another tab or window')
  })

  it('closes a pending removal when another tab leaves only one passkey', async () => {
    server({ 'GET /api/account/passkeys': [list([KEY_A, KEY_B]), list([KEY_A]), list([KEY_A])] })
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    expect(wrapper.find('#prks-passkey-remove-confirm-aaaa').exists()).toBe(true)
    activateSettingsCategory('general')
    await flushPromises()
    activateSettingsCategory('account')
    await flushPromises()
    expect(wrapper.find('#prks-passkey-remove-confirm-aaaa').exists()).toBe(false)
    expect(wrapper.get('[aria-label="Remove Laptop"]').attributes('disabled')).toBeDefined()
  })

  it.each([
    ['was not saved', 'Laptop'],
    ['was saved', 'Desk'],
  ])('shows the name the server kept when a rename answer is lost and it %s', async (_case, kept) => {
    let renamed = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        renamed = true
        throw new TypeError('Failed to fetch')
      }
      const name = renamed ? kept : 'Laptop'
      return new Response(JSON.stringify({ passkeys: [{ ...KEY_A, name }, KEY_B], recovery_codes_left: 10,
        recovery_codes_set: SET, step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-name-aaaa').setValue('Desk')
    await wrapper.get('#prks-passkey-name-aaaa').element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(wrapper.find('#prks-passkey-name-aaaa').exists()).toBe(false)
    expect(wrapper.get('[data-passkey-id="aaaa"] strong').text()).toBe(kept)
    expect(wrapper.text()).toContain('PRKS did not confirm the new name.')
  })

  it.each([
    ['answers', () => new Response(JSON.stringify({ removed: true }), { status: 200 }),
      'Laptop was removed. To end the sessions it may have signed in'],
    ['loses its answer', () => { throw new TypeError('Failed to fetch') },
      'PRKS did not confirm whether the passkey was removed. Check the list before you try again.'],
  ])('keeps a removal that %s beside the warning that the codes on screen were replaced', async (_case, reply, message) => {
    let set = SET
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        set = NEW_SET
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (init?.method === 'DELETE') {
        // Another tab replaced the codes shown here before this removal.
        set = '9e8d7c6b-5a49-4382-a716-151413121110'
        return reply()
      }
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10, recovery_codes_set: set,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('New recovery codes were made.')
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-remove-confirm-aaaa').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(wrapper.get('#prks-recovery-codes-replaced').text()).toContain('These recovery codes were replaced')
    expect(wrapper.text()).toContain(message)
  })

  it('keeps the controls locked until the list read after a lost removal answer settles', async () => {
    let read: (response: Response) => void = () => undefined
    let deleted = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deleted = true
        throw new TypeError('Failed to fetch')
      }
      const body = JSON.stringify({ passkeys: deleted ? [KEY_B] : [KEY_A, KEY_B], recovery_codes_left: 10,
        recovery_codes_set: SET, step_up_seconds_left: 300 })
      if (deleted) return new Promise<Response>((resolve) => { read = resolve })
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-remove-confirm-aaaa').trigger('click')
    await flushPromises()
    // The removed key is still on screen: nothing may act on it before the new read.
    expect(wrapper.get('#prks-account-passkeys-refreshing').text()).toContain('Reading the passkey list again')
    for (const selector of ['#prks-passkey-remove-confirm-aaaa', '[aria-label="Rename Phone"]', '#prks-passkey-add',
      '#prks-recovery-codes-new']) {
      expect(wrapper.get(selector).attributes('disabled'), selector).toBeDefined()
    }
    expect(wrapper.text()).toContain('PRKS did not confirm whether the passkey was removed.')
    read(new Response(JSON.stringify({ passkeys: [KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
      step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.find('#prks-account-passkeys-refreshing').exists()).toBe(false)
    expect(wrapper.find('[data-passkey-id="aaaa"]').exists()).toBe(false)
    expect(wrapper.get('#prks-passkey-add').attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).toContain('PRKS did not confirm whether the passkey was removed.')
  })

  it('offers the retry when the list read after a change fails', async () => {
    let failed = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        failed = true
        throw new TypeError('Failed to fetch')
      }
      if (failed) return new Response('<html>down</html>', { status: 502 })
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-name-aaaa').setValue('Desk')
    await wrapper.get('#prks-passkey-name-aaaa').element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(wrapper.text()).toContain('Passkeys could not be loaded.')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Try again')).toBe(true)
  })

  it('warns that saved codes no longer work when the read after them shows another set', async () => {
    let read: (response: Response) => void = () => undefined
    let made = false
    const other = '9e8d7c6b-5a49-4382-a716-151413121110'
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        made = true
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (made) return new Promise<Response>((resolve) => { read = resolve })
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    // Another tab replaced the set before the read that follows this replacement.
    read(new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: other,
      step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.get('#prks-recovery-codes-replaced').text()).toContain('These recovery codes were replaced')
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('New recovery codes were made.')
  })

  it('keeps the replacement warning when the read after the codes ends while Settings is closed', async () => {
    const reads: ((response: Response) => void)[] = []
    let made = false
    const other = '9e8d7c6b-5a49-4382-a716-151413121110'
    const answer = (set: string) => new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10,
      recovery_codes_set: set, step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        made = true
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (made) return new Promise<Response>((resolve) => { reads.push(resolve) })
      return answer(SET)
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    // Settings is closed (hidden, still mounted) while the read after the codes ends.
    reads[0]?.(answer(other))
    await flushPromises()
    settingsOpenCount.value += 1
    await flushPromises()
    reads[1]?.(answer(other))
    await flushPromises()
    expect(wrapper.get('#prks-recovery-codes-replaced').text()).toContain('These recovery codes were replaced')
    expect(wrapper.find('#prks-account-recovery-codes').exists()).toBe(false)
  })

  it('keeps the new codes but hides the old count and blocks a replacement while the list read fails', async () => {
    let made = false
    let down = true
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        made = true
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (made && down) return new Response('<html>down</html>', { status: 502 })
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: made ? 10 : 0,
        recovery_codes_set: made ? NEW_SET : null, step_up_seconds_left: 300 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = await mountPanel()
    expect(wrapper.get('#prks-recovery-codes-left').text()).toContain('0')
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Passkeys could not be loaded.')
    expect(wrapper.findAll('#prks-account-recovery-codes li')).toHaveLength(10)
    expect(wrapper.find('#prks-recovery-codes-left').exists()).toBe(false)
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    expect(wrapper.get('#prks-recovery-codes-new').attributes('disabled')).toBeDefined()
    down = false
    await wrapper.findAll('button').find((button) => button.text() === 'Try again')?.trigger('click')
    await flushPromises()
    expect(wrapper.get('#prks-recovery-codes-left').text()).toContain('10')
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    expect(JSON.parse(String((posts.at(-1)?.[1] as RequestInit).body))).toEqual({ replaces: NEW_SET })
  })

  it('keeps a removal locked when its answer is lost outside Account until the read on return ends', async () => {
    let reply: (error: Error) => void = () => undefined
    let read: (response: Response) => void = () => undefined
    let deleted = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deleted = true
        return new Promise<Response>((_resolve, reject) => { reply = reject })
      }
      if (deleted) return new Promise<Response>((resolve) => { read = resolve })
      return new Response(JSON.stringify({ passkeys: [KEY_A, KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-remove-confirm-aaaa').trigger('click')
    activateSettingsCategory('general')
    await flushPromises()
    reply(new TypeError('Failed to fetch'))
    await flushPromises()
    activateSettingsCategory('account')
    await flushPromises()
    expect(wrapper.get('#prks-account-passkeys-refreshing').text()).toContain('Reading the passkey list again')
    expect(wrapper.get('#prks-passkey-remove-confirm-aaaa').attributes('disabled')).toBeDefined()
    read(new Response(JSON.stringify({ passkeys: [KEY_B], recovery_codes_left: 10, recovery_codes_set: SET,
      step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await flushPromises()
    expect(wrapper.find('[data-passkey-id="aaaa"]').exists()).toBe(false)
    expect(wrapper.get('#prks-passkey-add').attributes('disabled')).toBeUndefined()
  })

  it('names no other tab when this tab\'s own second replacement loses its answer', async () => {
    let set = SET
    let made = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        made += 1
        set = made === 1 ? NEW_SET : '9e8d7c6b-5a49-4382-a716-151413121110'
        if (made === 2) throw new TypeError('Failed to fetch')
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: set,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-recovery-codes-replaced').exists()).toBe(false)
    expect(wrapper.text()).toContain('PRKS did not confirm')
  })

  it('moves focus to Try again when the codes are saved while the list cannot be read', async () => {
    let made = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        made = true
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (made) return new Response('<html>down</html>', { status: 502 })
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: SET,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    await flushPromises()
    expect(document.activeElement?.id).toBe('prks-account-passkeys-retry')
  })

  it('still warns after a failed recheck when the retry shows another tab replaced codes a read had confirmed', async () => {
    let set = SET
    let down = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        set = NEW_SET
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (down) return new Response('<html>down</html>', { status: 502 })
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: set,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('#prks-account-recovery-codes li')).toHaveLength(10)
    activateSettingsCategory('general')
    await flushPromises()
    set = '9e8d7c6b-5a49-4382-a716-151413121110'
    down = true
    activateSettingsCategory('account')
    await flushPromises()
    expect(wrapper.text()).toContain('Passkeys could not be loaded.')
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    down = false
    await wrapper.get('#prks-account-passkeys-retry').trigger('click')
    await flushPromises()
    expect(wrapper.get('#prks-recovery-codes-replaced').text()).toContain('These recovery codes were replaced')
    expect(wrapper.text()).not.toContain('New recovery codes were made.')
  })

  it('still warns when Settings reopens after a failed recheck and another tab replaced codes a read had confirmed', async () => {
    let set = SET
    let down = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account/recovery-codes') && init?.method === 'POST') {
        set = NEW_SET
        return new Response(JSON.stringify({ recovery_codes: CODES, recovery_codes_set: NEW_SET, login: 'ada' }), { status: 200 })
      }
      if (down) return new Response('<html>down</html>', { status: 502 })
      return new Response(JSON.stringify({ passkeys: [KEY_A], recovery_codes_left: 10, recovery_codes_set: set,
        step_up_seconds_left: 300 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-recovery-codes-new').trigger('click')
    await wrapper.get('#prks-recovery-codes-confirm').trigger('click')
    await flushPromises()
    activateSettingsCategory('general')
    await flushPromises()
    set = '9e8d7c6b-5a49-4382-a716-151413121110'
    down = true
    activateSettingsCategory('account')
    await flushPromises()
    await wrapper.get('#prks-recovery-codes-saved').trigger('click')
    down = false
    settingsOpenCount.value += 1
    await flushPromises()
    expect(wrapper.get('#prks-recovery-codes-replaced').text()).toContain('These recovery codes were replaced')
    expect(wrapper.findAll('#prks-account-recovery-codes li')).toHaveLength(0)
  })

  it('names sign-in, not a password change, when the session ended', async () => {
    server({
      'GET /api/account/passkeys': list([KEY_A, KEY_B], 10, 300),
      'DELETE /api/account/passkeys/aaaa': () => ({ status: 401, body: { error: 'not_authenticated' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Remove Laptop"]').trigger('click')
    await wrapper.get('#prks-passkey-remove-confirm-aaaa').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('You are signed out. Sign in again.')
    expect(wrapper.text()).not.toContain('change the password')
  })

  it('drops the empty-name error when a corrected name is sent', async () => {
    server({
      'GET /api/account/passkeys': list([KEY_A, KEY_B]),
      'PATCH /api/account/passkeys/aaaa': () => ({ status: 400, body: { error: 'invalid_name' } }),
    })
    const wrapper = await mountPanel()
    await wrapper.get('[aria-label="Rename Laptop"]').trigger('click')
    const field = wrapper.get('#prks-passkey-name-aaaa')
    await field.setValue('  ')
    await field.element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(wrapper.text()).toContain('Enter a name.')
    await field.setValue('Desk\u00a0key')
    await field.element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(wrapper.text()).not.toContain('Enter a name.')
    expect(wrapper.get('#prks-passkey-name-aaaa').attributes('aria-invalid')).toBe('false')
    expect(wrapper.text()).toContain('Tabs, line breaks and special spaces are not allowed.')
  })
})
