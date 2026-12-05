/**
 * The locales PRKS ships and the rule that picks one for a device.
 *
 * The message locale chooses the catalog. The formatting locale chooses how
 * dates and numbers look: it keeps the browser's region when that region
 * shares the message locale's language, so an en-GB browser reads English
 * messages with day-first dates.
 */

export interface LocaleInfo {
  /** BCP 47 code; also the catalog directory name under `locales/`. */
  readonly code: string
  /** The language's name in that language, shown in the language picker. */
  readonly nativeName: string
  readonly dir: 'ltr' | 'rtl'
}

export const SOURCE_LOCALE = 'en'

/**
 * Pseudo-locale for tests and manual review: English with accented letters,
 * brackets and about 40% extra length. Text that stays plain English under it
 * is not translated. It is never offered in the picker or chosen from the
 * browser languages.
 */
export const PSEUDO_LOCALE = 'en-XA'

/** Locales offered in Settings. Keep in sync with the directories under `locales/`. */
export const LOCALES: readonly LocaleInfo[] = [{ code: 'en', nativeName: 'English', dir: 'ltr' }]

export const SYSTEM_PREFERENCE = 'system'

/** `system`, or the code of a locale the device chose. */
export type LocalePreference = string

export interface ResolvedLocale {
  readonly messages: string
  readonly formatting: string
  readonly dir: 'ltr' | 'rtl'
}

function canonical(code: string): string | null {
  try {
    return Intl.getCanonicalLocales(code)[0] ?? null
  } catch {
    return null
  }
}

function language(code: string): string {
  return code.split('-')[0]!.toLowerCase()
}

function dirOf(code: string, supported: readonly LocaleInfo[]): 'ltr' | 'rtl' {
  return supported.find((info) => info.code === code)?.dir ?? 'ltr'
}

/** The supported locale that best serves one requested tag, or null. */
export function matchLocale(requested: string, supported: readonly LocaleInfo[]): string | null {
  const tag = canonical(requested)
  if (!tag) return null
  const exact = supported.find((info) => info.code.toLowerCase() === tag.toLowerCase())
  if (exact) return exact.code
  const base = supported.find((info) => info.code.toLowerCase() === language(tag))
  if (base) return base.code
  return supported.find((info) => language(info.code) === language(tag))?.code ?? null
}

/**
 * The message and formatting locales for a preference and the browser's
 * languages. An unknown or retired preference counts as `system`.
 */
export function resolveLocale(
  preference: LocalePreference | null,
  systemLanguages: readonly string[],
  supported: readonly LocaleInfo[] = LOCALES,
): ResolvedLocale {
  let messages: string | null = null
  if (preference === PSEUDO_LOCALE) {
    return { messages: PSEUDO_LOCALE, formatting: SOURCE_LOCALE, dir: 'ltr' }
  }
  if (preference && preference !== SYSTEM_PREFERENCE) messages = matchLocale(preference, supported)
  if (!messages) {
    for (const requested of systemLanguages) {
      messages = matchLocale(requested, supported)
      if (messages) break
    }
  }
  const tags = systemLanguages.map(canonical).filter((tag): tag is string => tag !== null)
  if (!messages) {
    // No catalog for the browser's languages: English text, but the browser's own formats.
    return { messages: SOURCE_LOCALE, formatting: tags[0] ?? SOURCE_LOCALE, dir: dirOf(SOURCE_LOCALE, supported) }
  }
  const sameLanguage = tags.filter((tag) => language(tag) === language(messages))
  const regional = sameLanguage.find((tag) => new Intl.Locale(tag).region) ?? sameLanguage[0]
  return { messages, formatting: regional ?? messages, dir: dirOf(messages, supported) }
}
