import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseDeploymentSettings } from '../../api/deployment-settings'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, openSettingsToLastCategory, resetSettingsNavigationForTests } from './navigation'
import SettingsDeployment from './SettingsDeployment.vue'
import { settingsPanelHost } from './test-support/panel'

const BODY = {
  settings: [
    { key: 'PRKS_HTTP_THREADS', summary: 'Requests at once.', value: '8', source: 'environment', default: '16' },
    { key: 'PRKS_DATABASE_URL', summary: 'Connection.', value: '(set, hidden)', source: 'environment', default: 'none' },
    { key: 'PRKS_AUTH', summary: 'Sign-in mode.', value: 'session', source: 'default', default: 'session' },
  ],
  editable_in_browser: false,
}

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

function answer(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function mountPanel(attach = false): VueWrapper {
  const wrapper = mount(SettingsDeployment, {
    attachTo: attach ? settingsPanelHost() : undefined,
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  return wrapper
}

describe('SettingsDeployment', () => {
  it('reads nothing until the Deployment category opens', async () => {
    const fetchMock = answer(200, BODY)
    mountPanel()
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('filters by source without fetching again, and returns to All if a refresh clears every override', async () => {
    const fetchMock = answer(200, BODY)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    await wrapper.get('#prks-deployment-set').trigger('click')
    expect(wrapper.findAll('[data-prks-setting]')).toHaveLength(2)
    expect(wrapper.text()).not.toContain('PRKS_AUTH')
    expect(wrapper.text()).toContain('(set, hidden)')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    answer(200, { ...BODY, settings: [BODY.settings[2]] })
    await wrapper.get('#prks-deployment-refresh').trigger('click')
    await flushPromises()
    expect(wrapper.get('#prks-deployment-set').attributes('disabled')).toBeDefined()
    expect(wrapper.get('#prks-deployment-all').attributes('aria-pressed')).toBe('true')
    expect(wrapper.text()).toContain('PRKS_AUTH')
  })

  it('hides the rows and API link after a refused refresh, then retries in place', async () => {
    answer(200, BODY)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    answer(403, { error: 'refused' })
    await wrapper.get('#prks-deployment-refresh').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-api-docs-link').exists()).toBe(false)
    expect(wrapper.find('#prks-deployment-settings').exists()).toBe(false)
    answer(200, BODY)
    await wrapper.get('.prks-form-actions button').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-api-docs-link').exists()).toBe(true)
    expect(wrapper.findAll('[data-prks-setting]')).toHaveLength(3)
  })

  it('keeps keyboard focus in the section when Refresh or Try again disappears', async () => {
    answer(200, BODY)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel(true)
    await flushPromises()
    answer(403, { error: 'refused' })
    const refresh = wrapper.get('#prks-deployment-refresh').element as HTMLButtonElement
    refresh.focus()
    refresh.click()
    await flushPromises()
    const retry = wrapper.get('.prks-form-actions button').element as HTMLButtonElement
    expect(document.activeElement).toBe(retry)
    answer(200, BODY)
    retry.click()
    await flushPromises()
    expect(document.activeElement?.id).toBe('prks-deployment-all')
  })

  it('lists each setting read-only, with its source', async () => {
    const fetchMock = answer(200, BODY)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/deployment-settings')
    const rows = wrapper.findAll('[data-prks-setting]')
    expect(rows.map((row) => row.attributes('data-prks-setting'))).toEqual([
      'PRKS_HTTP_THREADS', 'PRKS_DATABASE_URL', 'PRKS_AUTH',
    ])
    expect(rows[0]?.text()).toContain('8')
    expect(rows[0]?.text()).toContain('Set')
    expect(rows[2]?.text()).toContain('Default')
    expect(wrapper.get('#prks-deployment-summary').text()).toBe('2 of 3 settings are set; the rest have their defaults.')
    // Read-only: no input and no Save.
    expect(wrapper.findAll('input, select, textarea')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('Save')
    expect(wrapper.get('#prks-api-docs-link').attributes('href')).toBe('/api/docs')
  })

  it('tells a member who is not the owner why nothing shows', async () => {
    answer(403, { error: 'forbidden', code: 'forbidden' })
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('Only the Library owner can see how this PRKS is deployed.')
    expect(wrapper.find('#prks-api-docs-link').exists()).toBe(false)
  })

  it('refuses a body that claims the browser may edit', () => {
    expect(() => parseDeploymentSettings({ ...BODY, editable_in_browser: true })).toThrow()
    expect(() => parseDeploymentSettings({ settings: [{ ...BODY.settings[0], source: 'browser' }], editable_in_browser: false })).toThrow()
  })

  it('reads again when the category reopens, so a restart with new values shows', async () => {
    const after = { ...BODY, settings: [{ ...BODY.settings[0], value: '4' }, ...BODY.settings.slice(1)] }
    let body: unknown = BODY
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    const threads = () => wrapper.get('[data-prks-setting="PRKS_HTTP_THREADS"] .prks-deployment-list__value').text()
    expect(threads()).toBe('8')
    activateSettingsCategory('diagnostics')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    body = after
    activateSettingsCategory('deployment')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(threads()).toBe('4')
  })
  it('reads again when Settings reopens on Deployment without a category change', async () => {
    const after = { ...BODY, settings: [{ ...BODY.settings[0], value: '4' }, ...BODY.settings.slice(1)] }
    let body: unknown = BODY
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    const threads = () => wrapper.get('[data-prks-setting="PRKS_HTTP_THREADS"] .prks-deployment-list__value').text()
    expect(threads()).toBe('8')
    // Settings closes (nothing unmounts, the category stays), the host restarts PRKS, Settings reopens.
    body = after
    openSettingsToLastCategory()
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(threads()).toBe('4')
  })

  it('reads again on reopen after a failed first read', async () => {
    let status = 503
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(status === 200 ? BODY : { error: 'unavailable' }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    activateSettingsCategory('deployment')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.findAll('[data-prks-setting]')).toHaveLength(0)
    status = 200
    openSettingsToLastCategory()
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-prks-setting]')).toHaveLength(3)
  })
})
