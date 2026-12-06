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
import { sourceMessage, type SourceTree } from './source'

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

let source: SourceTree | null = null

/**
 * English messages this bundle carries. During an upgrade the service worker can
 * serve a cached `i18n.js` from an older build, which answers a newer key with
 * the key itself; `t` then shows the bundled English message instead.
 */
export function setSourceMessages(tree: SourceTree | null): void {
  source = tree
}

function lookup(key: string, params: Readonly<Record<string, string | number>> | undefined, tree: SourceTree | null): string {
  track()
  const runtime = i18nRuntime()
  const text = runtime.t(key, params)
  if (text !== key || !tree) return text
  const format = runtime.format
  const formatNumber = typeof format?.number === 'function' ? (value: number) => format.number(value) : undefined
  return sourceMessage(tree, key, params, formatNumber) ?? text
}

/** The message for `key` in the active locale, English when that locale lacks it. */
export function t<K extends MessageKey>(key: K, ...args: MessageArgs<K>): string {
  return lookup(key, args[0] as Readonly<Record<string, string | number>> | undefined, source)
}

/** `t` for a bundle that carries only the English catalog of one surface, such as a classic script. */
export function withSourceFallback(surface: string, english: SourceTree): typeof t {
  const own: SourceTree = { [surface]: english }
  return ((key: MessageKey, params?: Readonly<Record<string, string | number>>) => {
    const text = lookup(key, params, source)
    return text === key ? lookup(key, params, own) : text
  }) as typeof t
}

/** Date, time, number and list formatters for the active formatting locale. */
export function formatters(): Formatters {
  track()
  return i18nRuntime().format
}
