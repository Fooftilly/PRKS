import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, openSettingsToLastCategory, resetSettingsNavigationForTests } from './navigation'
import SettingsAccountNotices from './SettingsAccountNotices.vue'

const NOTICES = {
  notices: [
    { kind: 'sign_in_failed', count: 3, first_at: '2026-12-16T08:00:00+00:00', last_at: '2026-12-17T09:00:00+00:00', version: 41 },
    { kind: 'a_future_kind', count: 1, first_at: '2026-12-16T08:00:00+00:00', last_at: '2026-12-16T08:00:00+00:00', version: 7 },
    { kind: 'passkey_added', count: 1, first_at: '2026-12-16T08:00:00+00:00', last_at: '2026-12-16T08:00:00+00:00', version: 5 },
  ],
}

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

type Answer = { status: number; body: unknown }

function answers(reads: unknown[], dismiss: Answer = { status: 200, body: { dismissed: 2 } }): ReturnType<typeof vi.fn> {
  const queue = [...reads]
  const fetchMock = vi.fn(async (url: string) => {
    const { status, body } = String(url).endsWith('/dismiss')
      ? dismiss
      : { status: 200, body: queue.length > 1 ? queue.shift() : queue[0] }
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function dismissals(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/api/account/notices/dismiss'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
}

async function mountPanel(): Promise<VueWrapper> {
  activateSettingsCategory('account')
  const wrapper = mount(SettingsAccountNotices, {
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

describe('SettingsAccountNotices', () => {
  it('lists each known notice with its count and skips a kind it does not know', async () => {
    answers([NOTICES])
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('#prks-account-notices li')
    expect(rows.map((row) => row.attributes('data-notice-kind'))).toEqual(['sign_in_failed', 'passkey_added'])
    expect(rows[0].text()).toMatch(/^3 sign-ins failed at the password step\. Last: .*2026/)
    expect(rows[1].text()).toMatch(/^1 passkey was added\. Last: /)
  })

  it('dismisses the versions it showed and reads again', async () => {
    const fetchMock = answers([NOTICES, { notices: [] }])
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-notices-dismiss').trigger('click')
    await flushPromises()
    expect(dismissals(fetchMock)).toEqual([{ versions: [41, 5] }])
    expect(wrapper.text()).toContain('No security notices.')
  })

  it('keeps the notices and says so when the dismissal fails', async () => {
    answers([NOTICES], { status: 503, body: { error: 'unavailable' } })
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-notices-dismiss').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('#prks-account-notices li')).toHaveLength(2)
    expect(wrapper.text()).toContain('PRKS could not dismiss the notices. Try again.')
  })

  it('drops the error when the read after a lost answer shows the dismissal committed', async () => {
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/dismiss')) throw new TypeError('Failed to fetch')
      reads += 1
      return new Response(JSON.stringify(reads === 1 ? NOTICES : { notices: [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-notices-dismiss').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('No security notices.')
    expect(wrapper.text()).not.toContain('PRKS could not dismiss the notices.')
  })

  it('keeps the notices beside both errors when the dismissal and its refresh fail', async () => {
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/dismiss')) throw new TypeError('Failed to fetch')
      reads += 1
      if (reads === 2) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify(reads === 1 ? NOTICES : { notices: [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-notices-dismiss').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('#prks-account-notices li')).toHaveLength(2)
    expect(wrapper.text()).toContain('PRKS could not load the security notices.')
    expect(wrapper.text()).toContain('PRKS could not dismiss the notices. Try again.')
    await wrapper.findAll('button').find((button) => button.text() === 'Try again')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('No security notices.')
    expect(wrapper.text()).not.toContain('PRKS could not')
  })

  it('drops the dismissed lines when the read after a dismissal fails', async () => {
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/dismiss')) {
        return new Response(JSON.stringify({ dismissed: 2 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      reads += 1
      if (reads === 2) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify(NOTICES), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    await wrapper.get('#prks-account-notices-dismiss').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-account-notices').exists()).toBe(false)
    expect(wrapper.find('#prks-account-notices-dismiss').exists()).toBe(false)
    expect(wrapper.text()).toContain('PRKS could not load the security notices.')
    expect(wrapper.text()).not.toContain('PRKS could not dismiss')
  })

  it.each([
    ['Settings reopens', () => openSettingsToLastCategory()],
    ['the Account category returns', () => { activateSettingsCategory('general'); activateSettingsCategory('account') }],
  ])('reads again when %s while the first read is still out', async (_case, reopen) => {
    let releaseFirst: () => void = () => {}
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve })
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      reads += 1
      const body = reads === 1 ? { notices: [] } : NOTICES
      if (reads === 1) {
        await Promise.race([firstHeld, new Promise((_, reject) => init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))))])
      }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    reopen()
    await flushPromises()
    releaseFirst()
    await flushPromises()
    expect(reads).toBe(2)
    expect(wrapper.findAll('#prks-account-notices li')).toHaveLength(2)
  })

  it('reads once when Settings first opens on Account', async () => {
    const fetchMock = answers([NOTICES])
    resetSettingsNavigationForTests()
    const wrapper = mount(SettingsAccountNotices, {
      global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
    })
    mounted.push(wrapper)
    activateSettingsCategory('account')
    openSettingsToLastCategory()
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('#prks-account-notices li')).toHaveLength(2)
  })

  it('reads again from the retry after a failed read', async () => {
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      reads += 1
      return reads === 1
        ? new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 })
        : new Response(JSON.stringify(NOTICES), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('PRKS could not load the security notices.')
    const retry = wrapper.findAll('button').find((button) => button.text() === 'Try again')
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await flushPromises()
    expect(reads).toBe(2)
    expect(wrapper.findAll('#prks-account-notices li')).toHaveLength(2)
  })

  it('offers no dismissal when the answer is malformed', async () => {
    answers([{ notices: [{ kind: 'new_device', count: 1, first_at: 'x', last_at: 'x' }] }])
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('PRKS could not load the security notices.')
    expect(wrapper.find('#prks-account-notices-dismiss').exists()).toBe(false)
  })
})
