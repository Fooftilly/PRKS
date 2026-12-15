/** Settings categories. Presentation only: never a route and never a stored setting. */

export const SETTINGS_NARROW_MEDIA_QUERY = '(max-width: 640px)'

export const SETTINGS_CATEGORIES = [
  { id: 'general', icon: 'settings', labelKey: 'settings.category.general' },
  { id: 'account', icon: 'user', labelKey: 'settings.category.account' },
  { id: 'members', icon: 'users', labelKey: 'settings.category.members' },
  { id: 'reading', icon: 'bookOpen', labelKey: 'settings.category.reading' },
  { id: 'export', icon: 'download', labelKey: 'settings.category.export' },
  { id: 'backup', icon: 'archive', labelKey: 'settings.category.backup' },
  { id: 'storage', icon: 'hard-drive', labelKey: 'settings.category.storage' },
  { id: 'maintenance', icon: 'wrench', labelKey: 'settings.category.maintenance' },
  { id: 'diagnostics', icon: 'activity', labelKey: 'settings.category.diagnostics' },
  { id: 'deployment', icon: 'server', labelKey: 'settings.category.deployment' },
] as const

export type SettingsCategoryId = (typeof SETTINGS_CATEGORIES)[number]['id']

const IDS = new Set<string>(SETTINGS_CATEGORIES.map((category) => category.id))

export function settingsCategoryId(value: string | null | undefined): SettingsCategoryId {
  return value != null && IDS.has(value) ? (value as SettingsCategoryId) : 'general'
}
