import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  openSettingsToLastCategory,
  resetSettingsNavigationForTests,
  settingsActiveCategory,
  settingsSignOutRequested,
} from './navigation'
import SettingsRemoveBrowserData from './SettingsRemoveBrowserData.vue'

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

interface Browser {
  operations?: unknown[] | Error | (() => unknown[])
  restored?: unknown[] | Error | (() => unknown[])
  inventory?: Record<string, unknown> | Error | null
  removal?: { removed: boolean; kept: string[] }
  leaves?: boolean
  trusted?: boolean
  workspaces?: string[] | null | (() => string[])
}

const EMPTY = { storage: 'ok', emergencyStorage: 'ok', drafts: [], unreadable: [], emergency: [], unreadableEmergency: [] }

function browser(options: Browser = {}) {
  const signOut = vi.fn(async (_options?: { removeData?: boolean }) => ({ removal: options.removal ?? { removed: true, kept: [] } }))
  const reload = vi.fn()
  vi.stubGlobal('prksBrowserScope', { signOut, resolve: async () => ({}), trustedDevice: async () => options.trusted ?? false })
  vi.stubGlobal('location', { ...window.location, reload })
  vi.stubGlobal('prksSync', {
    store: {
      listOperations: async () => {
        if (options.operations instanceof Error) throw options.operations
        if (typeof options.operations === 'function') return options.operations()
        return options.operations ?? []
      },
      listRestored: async () => {
        if (options.restored instanceof Error) throw options.restored
        if (typeof options.restored === 'function') return options.restored()
        return options.restored ?? []
      },
    },
  })
  const inventory = options.inventory === undefined ? EMPTY : options.inventory
  vi.stubGlobal('prksEditorRecovery', {
    diagnostics: () => inventory === null ? null : {
      inventory: async () => {
        if (inventory instanceof Error) throw inventory
        return inventory
      },
    },
  })
  vi.stubGlobal('prksSavedWorkspaceIds', async () => {
    if (typeof options.workspaces === 'function') return options.workspaces()
    return options.workspaces === undefined ? [] : options.workspaces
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
    expect(document.activeElement).toBe(wrapper.get('#prks-account-remove-data-ask').element)
    expect(wrapper.find('#prks-account-remove-data-review').exists()).toBe(false)
    await confirm.trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledWith({ removeData: true })
    expect(reload).toHaveBeenCalledOnce()
  })

  it('names the unsent changes and recovery copies, and offers to review them first', async () => {
    const { signOut } = browser({
      operations: [{ op_id: 'o1', status: 'pending' }, { op_id: 'o2', status: 'conflict' }, { op_id: 'o3', status: 'acknowledged' }],
      inventory: { ...EMPTY, drafts: [{ draftId: 'd1' }], emergency: [{ key: 'k1' }], unreadableEmergency: [{ key: 'k2' }] },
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

  it('counts the changes kept for review after a restore as unsent', async () => {
    browser({ operations: [{ op_id: 'o1', status: 'pending' }], restored: [{ op_id: 'r1', status: 'pending' }] })
    const wrapper = await ask()
    expect(wrapper.get('[data-remove-data-changes]').text()).toBe('2 changes were not sent to the server yet.')
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete unsent work and sign out')
  })

  it.each([
    ['the queue cannot be read', { operations: new Error('denied') }],
    ['the restored changes cannot be read', { restored: new Error('denied') }],
    ['recovery storage is unavailable', { inventory: { ...EMPTY, storage: 'unavailable' } }],
    ['localStorage cannot be listed', { inventory: { ...EMPTY, emergencyStorage: 'unavailable' } }],
    ['a queued change has no id', { operations: [{ status: 'pending' }] }],
    ['recovery has no runtime', { inventory: null }],
    ['the recovery read fails', { inventory: new Error('failed') }],
  ])('treats unknown unsent work as unsent when %s', async (_case, options) => {
    browser(options as Browser)
    const wrapper = await ask()
    expect(wrapper.find('[data-remove-data-unknown]').exists()).toBe(true)
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete unsent work and sign out')
  })

  it('counts the pins that did not reach the server as unsent', async () => {
    const { signOut } = browser()
    vi.stubGlobal('prksPins', { unsent: () => ['{"key":"one"}', '{"key":"two"}'] })
    const wrapper = await ask()
    expect(wrapper.text()).toContain('2 changes')
    expect(signOut).not.toHaveBeenCalled()
  })

  it('keeps a known count visible when the other one is unknown', async () => {
    browser({ operations: [{ op_id: 'o1', status: 'pending' }], inventory: new Error('failed') })
    const wrapper = await ask()
    expect(wrapper.get('[data-remove-data-changes]').text()).toBe('1 change was not sent to the server yet.')
    expect(wrapper.find('[data-remove-data-unknown]').exists()).toBe(true)
  })

  it('asks again, with the new counts, when unsent work appeared after the question opened', async () => {
    let rows: unknown[] = []
    const { signOut, reload } = browser({ operations: () => rows, leaves: true })
    const wrapper = await ask()
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Remove data and sign out')
    rows = [{ op_id: 'late', status: 'pending' }]
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
    expect(wrapper.get('[data-remove-data-changes]').text()).toBe('1 change was not sent to the server yet.')
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete unsent work and sign out')
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledWith({ removeData: true })
  })

  it('names the saved workspaces, which the server has no copy of', async () => {
    const { signOut } = browser({ workspaces: ['w1', 'w2'] })
    const wrapper = await ask()
    expect(wrapper.get('[data-remove-data-workspaces]').text())
      .toBe('2 saved workspaces are kept only in this browser. PRKS has no copy of them on the server.')
    expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete saved workspaces and sign out')
    expect(wrapper.find('#prks-account-remove-data-review').exists()).toBe(false)
    expect(signOut).not.toHaveBeenCalled()
  })

  it('asks again when a workspace was saved after the question opened', async () => {
    let saved = ['w1']
    const { signOut } = browser({ workspaces: () => saved, leaves: true })
    const wrapper = await ask()
    saved = ['w1', 'w2']
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
    expect(wrapper.get('[data-remove-data-workspaces]').text()).toContain('2 saved workspaces')
  })

  it('asks again when a saved workspace was updated after the question opened', async () => {
    let saved = ['["w1",1,"layout a"]']
    const { signOut } = browser({ workspaces: () => saved, leaves: true })
    const wrapper = await ask()
    saved = ['["w1",2,"layout b"]']
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
  })

  it('asks again when a change kept for review after a restore appeared after the question opened', async () => {
    let restored: unknown[] = []
    const { signOut } = browser({ restored: () => restored, leaves: true })
    const wrapper = await ask()
    expect(wrapper.find('[data-remove-data-changes]').exists()).toBe(false)
    restored = [{ op_id: 'r1', status: 'pending' }]
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
    expect(wrapper.get('[data-remove-data-changes]').text()).toBe('1 change was not sent to the server yet.')
  })

  it('asks again, with the counts, when unsent work that could not be read at first is readable at the confirm', async () => {
    let readable = false
    const { signOut } = browser({
      operations: () => {
        if (!readable) throw new Error('failed')
        return [{ op_id: 'o1', status: 'pending' }]
      },
      leaves: true,
    })
    const wrapper = await ask()
    expect(wrapper.find('[data-remove-data-unknown]').exists()).toBe(true)
    readable = true
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
    expect(wrapper.find('[data-remove-data-unknown]').exists()).toBe(false)
    expect(wrapper.get('[data-remove-data-changes]').text()).toBe('1 change was not sent to the server yet.')
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledWith({ removeData: true })
  })

  it('removes when unsent work that could not be read at first is still unknown or empty at the confirm', async () => {
    for (const later of [() => { throw new Error('failed') }, () => []]) {
      let first = true
      const { signOut } = browser({
        operations: () => {
          if (first) throw new Error('failed')
          return later()
        },
      })
      const wrapper = await ask()
      first = false
      await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
      await flushPromises()
      expect(signOut).toHaveBeenCalledWith({ removeData: true })
    }
  })

  it('asks again when another tab added fields to a queued change that was shown', async () => {
    let fields: Record<string, string> = { title: 'A' }
    const { signOut } = browser({ operations: () => [{ op_id: 'o1', status: 'pending', payload: { fields } }], leaves: true })
    const wrapper = await ask()
    fields = { title: 'A', purpose: 'B' }
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
  })

  it('asks again when a recovery copy that was shown has newer text', async () => {
    let generation = 4
    const { signOut } = browser({
      inventory: {
        ...EMPTY,
        get drafts() { return [{ draftId: 'd1', generation, bodyLength: 3, updatedAt: generation }] },
      },
      leaves: true,
    })
    const wrapper = await ask()
    generation = 5
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
  })

  it('asks again when a page with an emergency copy that was shown adds a copy of another editor', async () => {
    let emergency = [{ key: 'k1', draftId: 'd1', generation: 1, at: 1 }]
    const { signOut } = browser({
      inventory: { ...EMPTY, get emergency() { return emergency } },
      leaves: true,
    })
    const wrapper = await ask()
    emergency = [...emergency, { key: 'k1', draftId: 'd2', generation: 1, at: 2 }]
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).not.toHaveBeenCalled()
    expect(wrapper.find('[data-remove-data-grew]').exists()).toBe(true)
  })

  it('removes when the queued changes and recovery copies shown are unchanged', async () => {
    const { signOut } = browser({
      operations: [{ op_id: 'o1', status: 'pending', payload: { fields: { title: 'A' } } }],
      inventory: { ...EMPTY, drafts: [{ draftId: 'd1', generation: 2, bodyLength: 3, updatedAt: 9 }], emergency: [{ key: 'k1', draftId: 'd1', generation: 2, at: 9 }], unreadableEmergency: [{ key: 'k2', raw: 'x' }] },
      leaves: true,
    })
    const wrapper = await ask()
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledWith({ removeData: true })
  })

  it('removes when the unsent work shown was sent meanwhile', async () => {
    let rows: unknown[] = [{ op_id: 'o1', status: 'pending' }]
    const { signOut } = browser({ operations: () => rows })
    const wrapper = await ask()
    rows = []
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(signOut).toHaveBeenCalledOnce()
  })

  it('says so when the page belongs to an account that is no longer signed in', async () => {
    const { signOut, reload } = browser()
    signOut.mockRejectedValueOnce(new Error('scope_changed'))
    const wrapper = await ask()
    await wrapper.get('#prks-account-remove-data-confirm').trigger('click')
    await flushPromises()
    expect(reload).not.toHaveBeenCalled()
    expect(wrapper.get('#prks-account-remove-data-ask').text()).toContain('not signed in here now')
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
    expect(wrapper.get('#prks-account-remove-data-kept').text()).toContain('could not remove all')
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

  describe('on a shared device', () => {
    function mountShared(): VueWrapper {
      const wrapper = mount(SettingsRemoveBrowserData, { attachTo: document.body, props: { shared: true } })
      mounted.push(wrapper)
      return wrapper
    }

    it('signs out and removes the data at once when nothing is unsent', async () => {
      const { signOut, reload } = browser()
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).toHaveBeenCalledWith({ removeData: true })
      expect(reload).toHaveBeenCalledOnce()
    })

    it('asks first when something was not sent', async () => {
      const { signOut } = browser({ operations: [{ op_id: 'o1', status: 'pending' }] })
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
      expect(wrapper.get('#prks-account-remove-data-ask').text()).toContain('This is a shared device')
      expect(wrapper.get('[data-remove-data-changes]').text()).toBe('1 change was not sent to the server yet.')
      expect(wrapper.get('#prks-account-remove-data-confirm').text()).toBe('Delete unsent work and sign out')
    })

    it('asks first when a workspace is saved, though nothing was sent', async () => {
      const { signOut } = browser({ workspaces: ['w1'] })
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
      expect(wrapper.get('[data-remove-data-workspaces]').text())
        .toBe('1 saved workspace is kept only in this browser. PRKS has no copy of it on the server.')
      expect(wrapper.find('[data-remove-data-changes]').exists()).toBe(false)
    })

    it('asks first when PRKS could not check for saved workspaces', async () => {
      const { signOut } = browser({ workspaces: null })
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
      expect(wrapper.get('[data-remove-data-workspaces-unknown]').text())
        .toBe('PRKS could not check this browser for saved workspaces.')
    })

    it('asks first when PRKS could not check for unsent work', async () => {
      const { signOut } = browser({ operations: new Error('blocked') })
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
      expect(wrapper.find('[data-remove-data-unknown]').exists()).toBe(true)
    })

    it('runs a sign-out started outside Settings once', async () => {
      const { signOut } = browser()
      settingsSignOutRequested.value = true
      mountShared()
      await flushPromises()
      expect(signOut).toHaveBeenCalledOnce()
      expect(settingsSignOutRequested.value).toBe(false)
    })

    it('asks a sidebar sign-out with the question in view and focused, never its danger button', async () => {
      const scroll = vi.fn()
      vi.stubGlobal('ResizeObserver', undefined)
      const original = HTMLElement.prototype.scrollIntoView
      HTMLElement.prototype.scrollIntoView = scroll
      try {
        const { signOut } = browser({ workspaces: ['W1'] })
        settingsSignOutRequested.value = true
        const wrapper = mountShared()
        await flushPromises()
        const question = wrapper.get('#prks-account-remove-data-ask').element
        expect(signOut).not.toHaveBeenCalled()
        expect(document.activeElement).toBe(question)
        expect(scroll.mock.contexts).toContain(question)
        expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
      } finally {
        HTMLElement.prototype.scrollIntoView = original
      }
    })

    it('asks instead when another tab recorded this browser as trusted meanwhile', async () => {
      const { signOut } = browser({ trusted: true })
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
      expect(wrapper.find('#prks-account-remove-data-ask').exists()).toBe(true)
    })

    it('does not run a request from an earlier open of Settings', async () => {
      const { signOut } = browser()
      settingsSignOutRequested.value = true
      openSettingsToLastCategory()
      mountShared()
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
    })

    it('moves focus to the question when a tab refuses to leave', async () => {
      const { signOut } = browser({ leaves: false })
      const wrapper = mountShared()
      await wrapper.get('#prks-account-remove-data').trigger('click')
      await flushPromises()
      expect(signOut).not.toHaveBeenCalled()
      expect(document.activeElement?.id).toBe('prks-account-remove-data-ask')
    })
  })

  it('leaves a sign-out request alone on a trusted device', async () => {
    const { signOut } = browser()
    settingsSignOutRequested.value = true
    await ask()
    expect(signOut).not.toHaveBeenCalled()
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
