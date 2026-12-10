/** Settings categories. Presentation only: never a route and never a stored setting. */

export const SETTINGS_NARROW_MEDIA_QUERY = '(max-width: 640px)'

export const SETTINGS_CATEGORIES = [
  { id: 'general', labelKey: 'settings.category.general' },
  { id: 'account', labelKey: 'settings.category.account' },
  { id: 'reading', labelKey: 'settings.category.reading' },
  { id: 'export', labelKey: 'settings.category.export' },
  { id: 'backup', labelKey: 'settings.category.backup' },
  { id: 'storage', labelKey: 'settings.category.storage' },
  { id: 'maintenance', labelKey: 'settings.category.maintenance' },
  { id: 'diagnostics', labelKey: 'settings.category.diagnostics' },
  { id: 'deployment', labelKey: 'settings.category.deployment' },
] as const

export type SettingsCategoryId = (typeof SETTINGS_CATEGORIES)[number]['id']

const IDS = new Set<string>(SETTINGS_CATEGORIES.map((category) => category.id))

export function settingsCategoryId(value: string | null | undefined): SettingsCategoryId {
  return value != null && IDS.has(value) ? (value as SettingsCategoryId) : 'general'
}
