import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetSettingsNavigationForTests, settingsActiveCategory } from './navigation'
import SettingsRemoveBrowserData from './SettingsRemoveBrowserData.vue'

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

interface Browser {
  operations?: unknown[] | Error
  inventory?: Record<string, unknown> | Error | null
  removal?: { removed: boolean; kept: string[] }
  leaves?: boolean
}

function browser(options: Browser = {}) {
  const signOut = vi.fn(async (_options?: { removeData?: boolean }) => ({ removal: options.removal ?? { removed: true, kept: [] } }))
  const reload = vi.fn()
  vi.stubGlobal('prksBrowserScope', { signOut })
  vi.stubGlobal('location', { ...window.location, reload })
  vi.stubGlobal('prksSync', {
    store: {
      listOperations: async () => {
        if (options.operations instanceof Error) throw options.operations
        return options.operations ?? []
      },
    },
  })
  const inventory = options.inventory === undefined
    ? { storage: 'ok', emergencyStorage: 'ok', drafts: [], unreadable: [], emergency: [], unreadableEmergency: [] }
    : options.inventory
  vi.stubGlobal('prksEditorRecovery', {
    diagnostics: () => inventory === null ? null : {
      inventory: async () => {
        if (inventory instanceof Error) throw inventory
        return inventory
      },
    },
  })
  if (options.leaves !== undefined) {
    vi.stubGlobal('prksWorkspaceLeaveAll', async (commit: () => Promise<boolean>) => options.leaves ? commit() : false)
  }
  return { signOut, reload }
}

async function ask(): Promise<VueWrapper> {
  const wrapper = mount(SettingsRemoveBrowserData, { attachTo: document.body })
  mounted.push(wrapper)
  await wrapper.get('#prks-account-remove-data').trigger('click')
  await flushPromises()
  return wrapper
}

describe('SettingsRemoveBrowserData', () => {
  it('asks first, then signs out with removal and reloads once everything is removed', async () => {
    const { signOut, reload } = browser()
    const wrapper = await ask()
    expect(signOut).not.toHaveBeenCalled()
    const confirm = wrapper.get('#prks-account-remove-data-confirm')
    expect(confirm.text()).toBe('Remove data and sign out')
    expect(document.activeElement).toBe(confirm.element)
    expect(wrapper.find('#prks-account-remove-data-review').exists()).toBe(false)
    await confirm.trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledWith({ removeData: true })
    expect(reload).toHaveBeenCalledOnce()
  })

  it('names the unsent changes and recovery copies, and offers to review them first', async () => {
    const { signOut } = browser({
      operations: [{ status: 'pending' }, { status: 'conflict' }, { status: 'acknowledged' }],
      inventory: { storage: 'ok', emergencyStorage: 'ok', drafts: [{}], unreadable: [], emergency: [{}], unreadableEmergency: [{}] },
    })
    const wrapper = await ask()
    expect(wrapper.get('[data-remove-data-changes]').text()).toBe('2 changes were not sent to the server yet.')
    expect(wrapper.get('[data-remove-data-drafts]').text()).toBe('3 recovery copies of unsaved text are kept in this browser.')
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete unsent work and sign out')
    await wrapper.get('#prks-account-remove-data-review').trigger('click')
    expect(settingsActiveCategory.value).toBe('diagnostics')
    expect(wrapper.find('#prks-account-remove-data-ask').exists()).toBe(false)
    expect(signOut).not.toHaveBeenCalled()
  })

  it.each([
    ['the queue cannot be read', { operations: new Error('denied') }],
    ['recovery storage is unavailable', { inventory: { storage: 'unavailable', emergencyStorage: 'ok', drafts: [], unreadable: [], emergency: [], unreadableEmergency: [] } }],
    ['localStorage cannot be listed', { inventory: { storage: 'ok', emergencyStorage: 'unavailable', drafts: [], unreadable: [], emergency: [], unreadableEmergency: [] } }],
    ['recovery has no runtime', { inventory: null }],
    ['the recovery read fails', { inventory: new Error('failed') }],
  ])('treats unknown unsent work as unsent when %s', async (_case, options) => {
    browser(options as Browser)
    const wrapper = await ask()
    expect(wrapper.find('[data-remove-data-unknown]').exists()).toBe(true)
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete unsent work and sign out')
  })

  it('changes nothing when a tab refuses to leave', async () => {
    const { reload } = browser({ leaves: false })
    const wrapper = await ask()
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(reload).not.toHaveBeenCalled()
    expect(wrapper.find('#prks-account-remove-data-ask').exists()).toBe(true)
  })

  it('says what the browser still holds, and reloads only when the user continues', async () => {
    const { reload } = browser({ removal: { removed: false, kept: ['prks-local-v2:x'] } })
    const wrapper = await ask()
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(reload).not.toHaveBeenCalled()
    expect(wrapper.get('#prks-account-remove-data-kept').text()).toContain('still in this browser')
    await wrapper.get('#prks-account-remove-data-continue').trigger('click')
    expect(reload).toHaveBeenCalledOnce()
  })

  it('keeps the question open after a failed sign-out', async () => {
    const { signOut, reload } = browser()
    signOut.mockRejectedValueOnce(new Error('sign_out_failed'))
    const wrapper = await ask()
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(reload).not.toHaveBeenCalled()
    expect(wrapper.get('#prks-account-remove-data-ask').text()).toContain('PRKS could not sign you out')
  })

  it('Cancel closes the question and removes nothing', async () => {
    const { signOut } = browser()
    const wrapper = await ask()
    await wrapper.get('[data-prks-escape-cancel]').trigger('click')
    await flushPromises()
    expect(wrapper.find('#prks-account-remove-data-ask').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('#prks-account-remove-data').element)
    expect(signOut).not.toHaveBeenCalled()
  })
})
