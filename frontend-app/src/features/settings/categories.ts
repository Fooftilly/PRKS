/** Settings categories. Presentation only: never a route and never a stored setting. */

export const SETTINGS_NARROW_MEDIA_QUERY = '(max-width: 640px)'

/** `needs` is the least role that can use the page. */
export const SETTINGS_CATEGORIES = [
  { id: 'general', group: 'you', needs: 'reader', icon: 'settings', labelKey: 'settings.category.general' },
  { id: 'account', group: 'you', needs: 'reader', icon: 'user', labelKey: 'settings.category.account' },
  { id: 'reading', group: 'you', needs: 'reader', icon: 'bookOpen', labelKey: 'settings.category.reading' },
  { id: 'export', group: 'you', needs: 'reader', icon: 'download', labelKey: 'settings.category.export' },
  { id: 'members', group: 'library', needs: 'owner', icon: 'users', labelKey: 'settings.category.members' },
  { id: 'players', group: 'library', needs: 'reader', icon: 'play', labelKey: 'settings.category.players' },
  { id: 'backup', group: 'library', needs: 'owner', icon: 'archive', labelKey: 'settings.category.backup' },
  { id: 'storage', group: 'library', needs: 'owner', icon: 'hard-drive', labelKey: 'settings.category.storage' },
  { id: 'maintenance', group: 'technical', needs: 'editor', icon: 'wrench', labelKey: 'settings.category.maintenance' },
  { id: 'diagnostics', group: 'technical', needs: 'reader', icon: 'activity', labelKey: 'settings.category.diagnostics' },
  { id: 'deployment', group: 'technical', needs: 'owner', icon: 'server', labelKey: 'settings.category.deployment' },
] as const

export const SETTINGS_GROUPS = [
  { id: 'you', labelKey: 'settings.group.you' },
  { id: 'library', labelKey: 'settings.group.library' },
  { id: 'technical', labelKey: 'settings.group.technical' },
] as const

export type SettingsCategoryId = (typeof SETTINGS_CATEGORIES)[number]['id']

const IDS = new Set<string>(SETTINGS_CATEGORIES.map((category) => category.id))

export function settingsCategoryId(value: string | null | undefined): SettingsCategoryId {
  return value != null && IDS.has(value) ? (value as SettingsCategoryId) : 'general'
}
