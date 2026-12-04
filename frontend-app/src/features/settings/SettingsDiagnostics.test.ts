import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsDiagnostics from './SettingsDiagnostics.vue'

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  delete window.prksOfflineClearCache
  delete window.prksConfirmDestructive
  delete window.prksLoadOfflineCacheStatus
})

async function clearWith(result: () => Promise<boolean>, status: () => Promise<void> = async () => {}): Promise<string> {
  window.prksConfirmDestructive = async () => true
  window.prksOfflineClearCache = result
  window.prksLoadOfflineCacheStatus = vi.fn(status)
  const wrapper = mount(SettingsDiagnostics, {
    global: { stubs: { EditorRecoveryDiagnostics: true, PerformanceDiagnostics: true } },
  })
  mounted.push(wrapper)
  await wrapper.get('#prks-offline-cache-clear-btn').trigger('click')
  await flushPromises()
  return wrapper.get('#prks-offline-cache-status').text()
}

describe('SettingsDiagnostics offline cache clear', () => {
  it('says the cache was cleared only when the runtime reports success', async () => {
    expect(await clearWith(async () => true)).toBe('Offline cache cleared.')
  })

  it('reports a clear the runtime could not finish', async () => {
    expect(await clearWith(async () => false)).toBe('Could not clear offline cache.')
  })

  it('keeps a successful clear when the status refresh fails', async () => {
    expect(await clearWith(async () => true, async () => Promise.reject(new Error('offline')))).toBe(
      'Offline cache cleared.',
    )
  })

  it('reports a clear that throws', async () => {
    expect(await clearWith(async () => Promise.reject(new Error('blocked')))).toBe('Could not clear offline cache.')
  })
})
