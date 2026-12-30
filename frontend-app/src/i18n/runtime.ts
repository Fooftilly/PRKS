/**
 * The PRKS message runtime: one per page, shared by classic scripts and Vue.
 *
 * i18next is the lookup and plural engine only. Callers use `t`, the
 * formatters and the preference API here, never i18next directly, so key
 * typing, fallback and formatting stay one contract.
 */
import { joinFacts, mainDirection } from './bidi'
import i18next, { type i18n as I18next } from 'i18next'
import type { CatalogTree } from './pseudo'
import { pseudoCatalog } from './pseudo'
import { createFormatters, type Formatters } from './format'
import {
  LOCALES,
  PSEUDO_LOCALE,
  SOURCE_LOCALE,
  SYSTEM_PREFERENCE,
  resolveLocale,
  type LocaleInfo,
  type LocalePreference,
  type ResolvedLocale,
} from './locales'

/** Device-local preference, like the theme. Absent means `system`. */
export const LOCALE_STORAGE_KEY = 'prks.locale'

export type MessageParamsInput = Readonly<Record<string, string | number>>

export interface PrksI18nRuntime {
  /** The catalog locale in use. */
  readonly locale: string
  /** The locale dates and numbers follow. */
  readonly formattingLocale: string
  readonly dir: 'ltr' | 'rtl'
  /** The catalog locale the browser languages choose, used by `system`. */
  readonly systemLocale: string
  /** `system` or a locale code, as stored on this device. */
  readonly preference: LocalePreference
  readonly locales: readonly LocaleInfo[]
  readonly format: Formatters
  t(key: string, params?: MessageParamsInput): string
  /** The English source message for `key`, whatever the active locale. */
  english(key: string, params?: MessageParamsInput): string
  /** True when the English source catalog has the key. */
  has(key: string): boolean
  setPreference(preference: LocalePreference): void
  /** Called after every locale change; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** Fills `data-i18n` text and `data-i18n-attr` attributes under `root`. */
  translateDom(root?: ParentNode): void
  joinFacts: typeof joinFacts
  mainDirection: typeof mainDirection
}

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export interface RuntimeOptions {
  catalogs: Record<string, CatalogTree>
  locales?: readonly LocaleInfo[]
  storage?: PreferenceStorage | null
  languages?: () => readonly string[]
  document?: Document | null
  /** Called on each lookup of a key that the English catalog lacks; the key text is shown. */
  onMissingKey?: (key: string) => void
}

function readPreference(storage: PreferenceStorage | null | undefined): LocalePreference {
  try {
    return storage?.getItem(LOCALE_STORAGE_KEY) || SYSTEM_PREFERENCE
  } catch {
    return SYSTEM_PREFERENCE
  }
}

function writePreference(storage: PreferenceStorage | null | undefined, preference: LocalePreference): void {
  try {
    if (preference === SYSTEM_PREFERENCE) storage?.removeItem(LOCALE_STORAGE_KEY)
    else storage?.setItem(LOCALE_STORAGE_KEY, preference)
  } catch {
    /* Storage can be full or blocked; the choice then lasts for this page only. */
  }
}

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/

/** Every message key of a catalog. A plural group also answers to its base key. */
function messageKeys(tree: CatalogTree, prefix = '', keys = new Set<string>()): Set<string> {
  for (const [name, value] of Object.entries(tree)) {
    const key = prefix + name
    if (typeof value === 'string') {
      keys.add(key)
      keys.add(key.replace(PLURAL_SUFFIX, ''))
    } else {
      messageKeys(value, key + '.', keys)
    }
  }
  return keys
}

/** A stored preference the picker cannot show counts as `system`. */
function normalizePreference(preference: LocalePreference, locales: readonly LocaleInfo[]): LocalePreference {
  if (preference === PSEUDO_LOCALE) return preference
  return locales.find((info) => info.code === preference)?.code ?? SYSTEM_PREFERENCE
}

const ATTRIBUTE_ENTRY = /^\s*([a-z][a-z0-9-]*)\s*:\s*([A-Za-z0-9_.]+)\s*$/

export function createI18nRuntime(options: RuntimeOptions): PrksI18nRuntime {
  const locales = options.locales ?? LOCALES
  const languages = options.languages ?? (() => [])
  const doc = options.document ?? null
  const listeners = new Set<() => void>()
  const reported = new Set<string>()
  const onMissingKey =
    options.onMissingKey ??
    ((key: string) => {
      if (reported.has(key)) return
      reported.add(key)
      console.warn(`PRKS i18n: no English message for "${key}"`)
    })

  const source = options.catalogs[SOURCE_LOCALE]
  if (!source) throw new Error('PRKS i18n: the English source catalog is missing')
  const resources: Record<string, { translation: CatalogTree }> = {}
  for (const [code, tree] of Object.entries(options.catalogs)) resources[code] = { translation: tree }
  resources[PSEUDO_LOCALE] = { translation: pseudoCatalog(source) }

  const sourceKeys = messageKeys(source)
  let preference = normalizePreference(readPreference(options.storage), locales)
  let resolved: ResolvedLocale = resolveLocale(preference, languages(), locales)
  let format = createFormatters(resolved.formatting)

  const engine: I18next = i18next.createInstance()
  engine
    .use({
      type: 'formatter',
      init() {},
      add() {},
      addCached() {},
      format: (value: unknown) => (typeof value === 'number' ? format.number(value) : value),
    })
    .init({
      resources,
      lng: SOURCE_LOCALE,
      fallbackLng: SOURCE_LOCALE,
      // A missing `pt-BR` message falls back to English, never to a `pt` catalog.
      load: 'currentOnly',
      initAsync: false,
      nsSeparator: false,
      keySeparator: '.',
      returnEmptyString: false,
      returnObjects: false,
      interpolation: { escapeValue: false, alwaysFormat: true },
    })

  function lookup(key: string, lng: string, params: MessageParamsInput | undefined): string {
    // Parameters stay in `replace`: spread into the options, a name like `lng` or `ns` would steer i18next.
    const count = params?.count
    return engine.t(key, { lng, replace: params ?? {}, ...(typeof count === 'number' ? { count } : {}) }) as string
  }

  function applyDocument(): void {
    if (!doc?.documentElement) return
    doc.documentElement.lang = resolved.messages
    doc.documentElement.dir = resolved.dir
  }

  const runtime: PrksI18nRuntime = {
    joinFacts,
    mainDirection,
    get locale() {
      return resolved.messages
    },
    get formattingLocale() {
      return resolved.formatting
    },
    get dir() {
      return resolved.dir
    },
    get preference() {
      return preference
    },
    get systemLocale() {
      return resolveLocale(SYSTEM_PREFERENCE, languages(), locales).messages
    },
    locales,
    get format() {
      return format
    },
    has(key) {
      return sourceKeys.has(key)
    },
    t(key, params) {
      if (!runtime.has(key)) {
        onMissingKey(key)
        return key
      }
      return lookup(key, resolved.messages, params)
    },
    english(key, params) {
      if (!runtime.has(key)) {
        onMissingKey(key)
        return key
      }
      return lookup(key, SOURCE_LOCALE, params)
    },
    setPreference(next) {
      const normalized = normalizePreference(next || SYSTEM_PREFERENCE, locales)
      writePreference(options.storage, normalized)
      const before = resolved
      preference = normalized
      resolved = resolveLocale(preference, languages(), locales)
      if (before.messages === resolved.messages && before.formatting === resolved.formatting) {
        for (const listener of [...listeners]) listener()
        return
      }
      format = createFormatters(resolved.formatting)
      applyDocument()
      if (doc) runtime.translateDom(doc)
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    translateDom(root = doc ?? undefined) {
      if (!root) return
      for (const el of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
        el.textContent = runtime.t(el.dataset.i18n ?? '')
      }
      for (const el of root.querySelectorAll<HTMLElement>('[data-i18n-attr]')) {
        for (const entry of (el.dataset.i18nAttr ?? '').split(';')) {
          const match = ATTRIBUTE_ENTRY.exec(entry)
          if (match) el.setAttribute(match[1]!, runtime.t(match[2]!))
        }
      }
    },
  }
  applyDocument()
  return runtime
}
