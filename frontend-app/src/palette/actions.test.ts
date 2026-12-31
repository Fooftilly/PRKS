import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SETTINGS_CATEGORIES } from '../features/settings/categories'
import { settingsActiveCategory, settingsSignOutRequested } from '../features/settings/navigation'
import { registerPaletteActions } from './actions'

let role: 'owner' | 'editor' | 'reader' | null
let trusted: boolean
const openModal = vi.fn()
const settled = () => new Promise((resolve) => setTimeout(resolve))
const listed = () => window.prksPaletteActions!()
const byId = (id: string) => listed().find((action) => action.id === id)

beforeEach(async () => {
  role = 'owner'
  trusted = true
  vi.stubGlobal('openModal', openModal)
  vi.stubGlobal('prksOfflineRuntimeState', () => 'online')
  vi.stubGlobal('prksBrowserScope', { role: () => role, authMode: () => 'session', resolve: async () => {}, trustedDevice: async () => trusted })
  registerPaletteActions(window)
  await settled()
})
afterEach(() => {
  vi.unstubAllGlobals()
  openModal.mockReset()
  settingsActiveCategory.value = 'general'
  settingsSignOutRequested.value = false
})

describe('the actions of Search or jump', () => {
  it('open every page of Settings that the role can use', () => {
    for (const { id } of SETTINGS_CATEGORIES) {
      window.prksRunPaletteAction!(`settings-${id}`)
      expect(settingsActiveCategory.value).toBe(id)
      expect(openModal).toHaveBeenLastCalledWith('settings-modal')
    }
    role = 'reader'
    expect(listed().filter((action) => action.id.startsWith('settings-')).map((action) => action.id))
      .toEqual(['settings-general', 'settings-account', 'settings-reading', 'settings-export', 'settings-players', 'settings-diagnostics'])
  })

  it('change the theme', () => {
    const commit = vi.fn()
    vi.stubGlobal('prksCommitTheme', commit)
    window.prksRunPaletteAction!('theme-dark')
    expect(commit).toHaveBeenCalledWith('dark')
    expect(byId('theme-system')?.keywords).toContain('dark')
  })

  it('say why they are not available, and then do nothing', () => {
    role = 'editor'
    expect(byId('download-backup')?.unavailable).toBe('Only an owner of this Library can download a backup.')
    role = 'owner'
    vi.stubGlobal('prksOfflineRuntimeState', () => 'offline')
    expect(byId('download-backup')?.unavailable).toBe('Needs a connection to PRKS')
    expect(byId('import-citations')?.unavailable).toBe('Needs a connection to PRKS')
    window.prksRunPaletteAction!('download-backup')
    expect(openModal).not.toHaveBeenCalled()
  })

  it('ask before a sign-out', async () => {
    window.prksRunPaletteAction!('sign-out')
    await settled()
    expect(settingsActiveCategory.value).toBe('account')
    expect(settingsSignOutRequested.value).toBe(false)
    trusted = false
    window.prksRunPaletteAction!('sign-out')
    await settled()
    expect(settingsSignOutRequested.value).toBe(true)
  })
})
