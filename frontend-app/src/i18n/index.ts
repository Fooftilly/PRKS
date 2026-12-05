/**
 * Typed message lookup and formatting for Vue and TypeScript modules.
 *
 * Every call reads the page's one runtime, `globalThis.prksI18n`, which
 * `frontend/js/i18n.js` installs before any other script. Inside the Vue
 * application each lookup also reads the reactive locale, so templates and
 * computed values repaint when the language changes.
 */
import type { MessageParams } from './generated/messages'
import type { Formatters } from './format'
import type { PrksI18nRuntime } from './runtime'

export type MessageKey = keyof MessageParams
/** Keys of messages without parameters: the type for lookup tables (`Record<Status, PlainMessageKey>`). */
export type PlainMessageKey = { [K in MessageKey]: [MessageParams[K]] extends [never] ? K : never }[MessageKey]
export type { Formatters } from './format'

type MessageArgs<K extends MessageKey> = [MessageParams[K]] extends [never] ? [] : [params: MessageParams[K]]

/** Text resolved at render time, so a message already on screen follows a language change. */
export type LiveText = () => string
export const NO_TEXT: LiveText = () => ''

let track: () => void = () => {}

/** Registers the reactive read that each lookup performs (`./vue.ts`). */
export function setLocaleTracker(read: () => void): void {
  track = read
}

export function i18nRuntime(): PrksI18nRuntime {
  const runtime = (globalThis as { prksI18n?: PrksI18nRuntime }).prksI18n
  if (!runtime) throw new Error('PRKS i18n: /js/i18n.js did not load before this module')
  return runtime
}

/** The message for `key` in the active locale, English when that locale lacks it. */
export function t<K extends MessageKey>(key: K, ...args: MessageArgs<K>): string {
  track()
  return i18nRuntime().t(key, args[0] as Readonly<Record<string, string | number>> | undefined)
}

/** Date, time, number and list formatters for the active formatting locale. */
export function formatters(): Formatters {
  track()
  return i18nRuntime().format
}
