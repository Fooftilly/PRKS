import { VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Dictionary } from '../../api/dictionaries'
import { createPrksQueryClient } from '../../query/client'
import { settingsActiveCategory, settingsOpen } from './navigation'
import SettingsDictionaries from './SettingsDictionaries.vue'

enableAutoUnmount(afterEach)

const row = (language: Dictionary['language'], more: Partial<Dictionary> = {}): Dictionary => ({
  language, state: 'available', error: null, download_bytes: 34_000_000, stored_bytes: 53_000_000,
  read_bytes: 0, total_bytes: 34_000_000, entries: 0, published: null, ...more,
})

let rows: Dictionary[]
let calls: string[]
let failing: boolean
let lost: boolean

beforeEach(() => {
  vi.useFakeTimers()
  rows = [row('en'), row('sh')]
  calls = []
  failing = false
  lost = false
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${path}`)
    if (failing) throw new TypeError('offline')
    const language = path.split('/').pop()
    if (method === 'PUT') rows = rows.map((each) => (each.language === language ? { ...each, state: 'loading', error: null } : each))
    if (method === 'PUT' && lost) throw new TypeError('lost')
    if (method === 'DELETE') rows = rows.map((each) => (each.language === language ? row(each.language) : each))
    return new Response(JSON.stringify({ dictionaries: rows }))
  }))
  settingsActiveCategory.value = 'reading'
  settingsOpen.value = true
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete window.prksConfirmDestructive
  settingsActiveCategory.value = 'general'
  settingsOpen.value = false
  document.body.innerHTML = ''
})

async function show(owns = true) {
  const wrapper = mount(SettingsDictionaries, {
    props: { owns }, attachTo: document.body, global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  await vi.advanceTimersByTimeAsync(20)
  await flushPromises()
  return wrapper
}

describe('SettingsDictionaries', () => {
  it('names the cost before a download, follows it, and removes the dictionary after a question', async () => {
    const wrapper = await show()
    const sh = () => wrapper.get('[data-prks-dictionary="sh"]')
    expect(sh().text()).toContain('Download 32 MB, takes 51 MB in PRKS')
    await sh().get('button').trigger('click')
    await flushPromises()
    expect(calls.slice(-2)).toEqual(['PUT /api/dictionaries/sh', 'GET /api/dictionaries'])
    expect(sh().text()).toContain('Waiting to start…')
    expect(document.activeElement).toBe(sh().get('button').element)

    rows[1] = row('sh', { state: 'loading', read_bytes: 17_000_000 })
    await vi.advanceTimersByTimeAsync(1600)
    await flushPromises()
    expect(sh().get('progress').attributes()).toMatchObject({ max: '34000000', value: '17000000' })
    expect(sh().text()).toContain('16 MB of 32 MB')

    rows[1] = row('sh', { state: 'ready', entries: 60_000, stored_bytes: 52_428_800, published: '2026-10-30' })
    await vi.advanceTimersByTimeAsync(1600)
    await flushPromises()
    expect(sh().text()).toContain('60,000 words, takes 50 MB, as of Oct 30, 2026')
    const reads = calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(reads)

    const confirm = vi.fn(async () => false)
    window.prksConfirmDestructive = confirm
    await sh().get('button').trigger('click')
    await flushPromises()
    expect(calls).toHaveLength(reads)
    confirm.mockResolvedValue(true)
    await sh().get('button').trigger('click')
    await flushPromises()
    expect(calls.slice(-2)).toEqual(['DELETE /api/dictionaries/sh', 'GET /api/dictionaries'])
    expect(sh().attributes('data-prks-dictionary-state')).toBe('available')
  })

  it('says why a download failed and offers another try', async () => {
    rows[0] = row('en', { state: 'failed', error: 'unreachable' })
    const wrapper = await show()
    const en = wrapper.get('[data-prks-dictionary="en"]')
    expect(en.text()).toContain('The PRKS server needs a connection to kaikki.org.')
    failing = true
    await en.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('PRKS is not reachable. Try again when the connection is back.')
    expect(en.get('button').text()).toBe('Try again')
  })

  it('finds a download that began although its answer was lost', async () => {
    const wrapper = await show()
    lost = true
    await wrapper.get('[data-prks-dictionary="en"] button').trigger('click')
    await vi.advanceTimersByTimeAsync(20)
    await flushPromises()
    expect(wrapper.get('[data-prks-dictionary="en"]').attributes('data-prks-dictionary-state')).toBe('loading')
  })

  it('asks nothing while Settings is closed, and reads the list again when it opens on the same page', async () => {
    rows[1] = row('sh', { state: 'loading', read_bytes: 17_000_000 })
    const wrapper = await show()
    settingsOpen.value = false
    await flushPromises()
    const reads = calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(reads)
    rows[1] = row('sh', { state: 'ready', entries: 60_000 })
    settingsOpen.value = true
    await vi.advanceTimersByTimeAsync(20)
    await flushPromises()
    expect(wrapper.get('[data-prks-dictionary="sh"]').attributes('data-prks-dictionary-state')).toBe('ready')
  })

  it('has no buttons for another member', async () => {
    const wrapper = await show(false)
    expect(wrapper.text()).toContain('The owner of the Library downloads the dictionaries.')
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('reads the list again after it could not be read', async () => {
    failing = true
    const wrapper = await show()
    expect(wrapper.text()).toContain('PRKS could not read the list of dictionaries.')
    failing = false
    await wrapper.get('button').trigger('click')
    await vi.advanceTimersByTimeAsync(20)
    await flushPromises()
    expect(wrapper.find('[data-prks-dictionary="en"]').exists()).toBe(true)
  })
})
