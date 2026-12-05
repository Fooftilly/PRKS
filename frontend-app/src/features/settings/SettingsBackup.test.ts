import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { t } from '../../i18n'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime, type PrksI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import RestoreConfirmForm from './RestoreConfirmForm.vue'
import SettingsBackup from './SettingsBackup.vue'
import SettingsMaintenance from './SettingsMaintenance.vue'
import { resetRestoreConfirm, restoreSession } from './restore-session'

const original = window.prksI18n
const mounted: VueWrapper[] = []
let runtime: PrksI18nRuntime

beforeEach(() => {
  runtime = createI18nRuntime({
    catalogs: {
      en: bundledCatalogs().en!,
      de: {
        settings: {
          backup: { unavailable: 'Sicherung nicht verfügbar.', summary: { works: 'Werke' } },
          maintenance: { textIndex: { unavailable: 'Neuaufbau nicht verfügbar.' } },
        },
      },
    },
    locales: [
      { code: 'en', nativeName: 'English', dir: 'ltr' },
      { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
    ],
    storage: null,
    languages: () => ['en-US'],
  })
  window.prksI18n = runtime
  installLocaleReactivity(runtime)
})

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  delete window.prksStageBackup
  delete window.prksReindexPdfText
  resetRestoreConfirm()
  window.prksI18n = original
})

function mountPanel<T>(component: T): VueWrapper {
  const wrapper = mount(component as never, { attachTo: document.body })
  mounted.push(wrapper)
  return wrapper
}

it('repaints a verified backup summary after a language change', async () => {
  window.prksStageBackup = async () => ({ token: 't1', summary: { works: 3 } })
  const wrapper = mountPanel(SettingsBackup)
  const input = wrapper.get('#prks-backup-file-input').element
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.zip')] })
  await wrapper.get('#prks-backup-verify-btn').trigger('click')
  await flushPromises()
  expect(wrapper.get('#prks-backup-verified-panel').text()).toContain('Works: 3')
  runtime.setPreference('de')
  await flushPromises()
  expect(wrapper.get('#prks-backup-verified-panel').text()).toContain('Werke: 3')
})

it('repaints local unavailable messages after a language change', async () => {
  const backup = mountPanel(SettingsBackup)
  const input = backup.get('#prks-backup-file-input').element
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.zip')] })
  await backup.get('#prks-backup-verify-btn').trigger('click')
  const maintenance = mountPanel(SettingsMaintenance)
  await maintenance.get('#prks-reindex-pdf-text-btn').trigger('click')
  await flushPromises()
  expect(backup.get('#prks-backup-restore-status').text()).toBe('Backup API unavailable.')
  expect(maintenance.get('#prks-reindex-pdf-text-status').text()).toBe('PDF rebuild API unavailable.')
  runtime.setPreference('de')
  await flushPromises()
  expect(backup.get('#prks-backup-restore-status').text()).toBe('Sicherung nicht verfügbar.')
  expect(maintenance.get('#prks-reindex-pdf-text-status').text()).toBe('Neuaufbau nicht verfügbar.')
})

it('repaints the restore dialog status after a language change', async () => {
  const dialog = mountPanel(RestoreConfirmForm)
  restoreSession.confirmStatus = () => t('settings.backup.unavailable')
  await flushPromises()
  expect(dialog.get('#prks-restore-confirm-status').text()).toBe('Backup API unavailable.')
  runtime.setPreference('de')
  await flushPromises()
  expect(dialog.get('#prks-restore-confirm-status').text()).toBe('Sicherung nicht verfügbar.')
})
