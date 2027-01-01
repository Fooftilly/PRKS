import { i18nRuntime } from '../../i18n'

/** The name of a language in the language of the app. */
export function languageName(code: string): string {
  return new Intl.DisplayNames([i18nRuntime().locale], { type: 'language' }).of(code) ?? code
}

/** What a file can be written in, by name. */
export function languageChoices(): { code: string; name: string }[] {
  const order = new Intl.Collator(i18nRuntime().locale)
  return (window.PRKS_WORK_LANGUAGES ?? [])
    .map((code) => ({ code, name: languageName(code) }))
    .sort((a, b) => order.compare(a.name, b.name))
}
