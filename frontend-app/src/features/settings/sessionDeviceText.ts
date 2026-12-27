import type { SessionDevice } from '../../api/session-device'
import { t } from '../../i18n'

/** "Chrome on Linux", the one that is known, or "Unknown device". */
export function deviceText({ browser, system }: SessionDevice): string {
  if (browser && system) return t('settings.sessionDevice.browserOnSystem', { browser, system })
  return browser ?? system ?? t('settings.sessionDevice.unknown')
}

/** The user's own name for the device, else its browser and system. */
export function deviceTitle(device: SessionDevice & { name?: string | null }): string {
  return device.name || deviceText(device)
}
