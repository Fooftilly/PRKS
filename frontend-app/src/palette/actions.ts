/**
 * The pages of Settings and the common actions that Search or jump offers (#2271).
 * `command-palette.js` matches and lists them; what one does is only here.
 */
import { canSignOut, deviceTrust, onSignInModeLearned } from '../api/account'
import { startBackupDownload } from '../features/settings/backup-download'
import { isOnline } from '../components/use-connected'
import { SETTINGS_CATEGORIES, type SettingsCategoryId } from '../features/settings/categories'
import { openSettingsTo, openSettingsToSignOut } from '../features/settings/navigation'
import { t, type PlainMessageKey } from '../i18n'

export interface PaletteAction {
  readonly id: string
  readonly label: string
  readonly keywords: readonly string[]
  readonly icon: string
  /** Why it cannot be used now; it is listed with this text and does nothing. */
  readonly unavailable?: string
  /** It changes the Library, so a Reader is not offered it. */
  readonly edits?: boolean
}

const SETTINGS_WORDS: Record<SettingsCategoryId, PlainMessageKey> = {
  general: 'palette.words.general',
  account: 'palette.words.account',
  reading: 'palette.words.reading',
  export: 'palette.words.export',
  members: 'palette.words.members',
  backup: 'palette.words.backup',
  players: 'palette.words.players',
  storage: 'palette.words.storage',
  maintenance: 'palette.words.maintenance',
  diagnostics: 'palette.words.diagnostics',
  deployment: 'palette.words.deployment',
}
const THEMES = [
  { theme: 'dark', icon: 'moon', label: 'palette.theme.dark' },
  { theme: 'light', icon: 'sun', label: 'palette.theme.light' },
  { theme: 'system', icon: 'monitor', label: 'palette.theme.system' },
] as const satisfies readonly { theme: string, icon: string, label: PlainMessageKey }[]
const RANK = { reader: 0, editor: 1, owner: 2 }

const words = (key: PlainMessageKey) => t(key).split(',').map((word) => word.trim()).filter(Boolean)

/** The role by the last answer of the server. Without one every page shows, as in Settings. */
function rank(): number {
  const role = window.prksBrowserScope?.role?.()
  return role ? RANK[role] : RANK.owner
}

export function paletteActions(signsOut: boolean): (PaletteAction & { run(): void })[] {
  const offline = isOnline(window.prksOfflineRuntimeState?.()) ? undefined : t('palette.needsConnection')
  const themeWords = words('palette.words.theme')
  return [
    ...THEMES.map(({ theme, icon, label }) => ({
      id: `theme-${theme}`, label: t(label), keywords: themeWords, icon,
      run: () => window.prksCommitTheme?.(theme),
    })),
    {
      id: 'download-backup', label: t('palette.action.downloadBackup'), keywords: words('palette.words.backup'), icon: 'download',
      unavailable: rank() < RANK.owner ? t('settings.backup.ownerOnly') : offline,
      run: () => {
        // The page shows how far the backup is, and can stop it.
        openSettingsTo('backup')
        void startBackupDownload()
      },
    },
    {
      id: 'import-citations', label: t('palette.action.import'), keywords: words('palette.words.import'), icon: 'inbox',
      unavailable: offline, edits: true,
      run: () => window.prksNavigate?.('#/processing-files'),
    },
    ...SETTINGS_CATEGORIES.filter((category) => RANK[category.needs] <= rank()).map((category) => ({
      id: `settings-${category.id}`, label: t('palette.settingsPage', { page: t(category.labelKey) }),
      keywords: words(SETTINGS_WORDS[category.id]), icon: 'settings',
      run: () => openSettingsTo(category.id),
    })),
    ...(signsOut ? [{
      id: 'sign-out', label: t('shell.signOut.label'), keywords: words('palette.words.signOut'), icon: 'log-out',
      run: () => {
        // One key press must not end the session: Settings asks, or shows the button.
        void deviceTrust().then((trust) => trust === 'trusted' ? openSettingsTo('account') : openSettingsToSignOut())
      },
    }] : []),
  ]
}

export function registerPaletteActions(target: Window): void {
  let signsOut = false
  const learn = () => { void canSignOut().then((can) => { signsOut = can }) }
  learn()
  onSignInModeLearned(learn)
  target.prksPaletteActions = () => paletteActions(signsOut).map(({ run: _run, ...action }) => action)
  target.prksRunPaletteAction = (id) => {
    const action = paletteActions(signsOut).find((entry) => entry.id === id)
    if (action && !action.unavailable) action.run()
  }
}
