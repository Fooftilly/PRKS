import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createI18nRuntime, LOCALE_STORAGE_KEY, type RuntimeOptions } from './runtime'
import { PSEUDO_LOCALE, resolveLocale, type LocaleInfo } from './locales'
import { pseudoLocalize } from './pseudo'

const LOCALES: LocaleInfo[] = [
  { code: 'en', nativeName: 'English', dir: 'ltr' },
  { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
  { code: 'ar', nativeName: 'العربية', dir: 'rtl' },
]

const CATALOGS = {
  en: {
    demo: {
      greeting: 'Hello, {{name}}',
      onlyEnglish: 'Only in English',
      label: 'Label',
      files_one: '{{count}} file',
      files_other: '{{count}} files',
      reserved: '{{ns}} {{lng}} {{replace}} {{skipInterpolation}} {{defaultValue}}',
    },
  },
  de: { demo: { greeting: 'Hallo, {{name}}', files_one: '{{count}} Datei', files_other: '{{count}} Dateien' } },
  ar: { demo: { greeting: 'مرحبا {{name}}', label: 'تسمية' } },
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  }
}

beforeAll(() => {
  vi.stubEnv('TZ', 'UTC')
})
afterAll(() => {
  vi.unstubAllEnvs()
})

function make(options: Partial<RuntimeOptions> = {}) {
  return createI18nRuntime({ catalogs: CATALOGS, locales: LOCALES, languages: () => ['en-US'], ...options })
}

describe('message lookup', () => {
  it('reads engine option names as plain parameters', () => {
    const t = make().t as (key: string, params: Record<string, unknown>) => string
    expect(t('demo.reserved', { ns: 'a', lng: 'b', replace: 'c', skipInterpolation: 'd', defaultValue: 'e' })).toBe('a b c d e')
  })

  it('interpolates parameters and keeps user text unchanged', () => {
    const runtime = make()
    expect(runtime.t('demo.greeting', { name: '<b>Ada & "Bob"</b> {{x}}' })).toBe('Hello, <b>Ada & "Bob"</b> {{x}}')
  })

  it('chooses the plural form by count and formats the number', () => {
    const runtime = make()
    expect(runtime.t('demo.files', { count: 1 })).toBe('1 file')
    expect(runtime.t('demo.files', { count: 12345 })).toBe('12,345 files')
    runtime.setPreference('de')
    expect(runtime.t('demo.files', { count: 1 })).toBe('1 Datei')
    expect(runtime.t('demo.files', { count: 12345 })).toBe('12.345 Dateien')
  })

  it('falls back to English for a message the active locale lacks', () => {
    const runtime = make({ storage: memoryStorage({ [LOCALE_STORAGE_KEY]: 'de' }) })
    expect(runtime.locale).toBe('de')
    expect(runtime.t('demo.greeting', { name: 'Ada' })).toBe('Hallo, Ada')
    expect(runtime.t('demo.onlyEnglish')).toBe('Only in English')
  })

  it('reads the English source message in any locale', () => {
    const runtime = make({ storage: memoryStorage({ [LOCALE_STORAGE_KEY]: 'de' }) })
    expect(runtime.english('demo.greeting', { name: 'Ada' })).toBe('Hello, Ada')
    expect(runtime.english('demo.missing')).toBe('demo.missing')
  })

  it('shows the key and reports every lookup when English lacks the message', () => {
    const onMissingKey = vi.fn()
    const runtime = make({ onMissingKey })
    expect(runtime.t('demo.nope')).toBe('demo.nope')
    expect(runtime.t('demo.nope')).toBe('demo.nope')
    expect(onMissingKey).toHaveBeenCalledTimes(2)
    expect(runtime.has('demo.files')).toBe(true)
    expect(runtime.has('demo.nope')).toBe(false)
  })

  it('treats a group of messages as a missing message', () => {
    const onMissingKey = vi.fn()
    const runtime = make({ onMissingKey })
    expect(runtime.has('demo')).toBe(false)
    expect(runtime.t('demo')).toBe('demo')
    expect(onMissingKey).toHaveBeenCalledWith('demo')
    expect(runtime.has('demo.files_one')).toBe(true)
  })

  it('warns once per missing key by default', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const runtime = make()
      runtime.t('demo.nope')
      runtime.t('demo.nope')
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('locale preference', () => {
  it('persists an explicit choice and clears it for system', () => {
    const storage = memoryStorage()
    const runtime = make({ storage })
    runtime.setPreference('de')
    expect(storage.data.get(LOCALE_STORAGE_KEY)).toBe('de')
    expect(make({ storage }).locale).toBe('de')
    runtime.setPreference('system')
    expect(storage.data.has(LOCALE_STORAGE_KEY)).toBe(false)
    expect(runtime.preference).toBe('system')
  })

  it('reads a retired or unknown stored language as system', () => {
    const storage = memoryStorage({ [LOCALE_STORAGE_KEY]: 'xx-retired' })
    const runtime = make({ storage })
    expect(runtime.preference).toBe('system')
    expect(runtime.locale).toBe('en')
    runtime.setPreference('fr')
    expect(runtime.preference).toBe('system')
    expect(storage.data.has(LOCALE_STORAGE_KEY)).toBe(false)
  })

  it('keeps the pseudo-locale as a stored preference', () => {
    const runtime = make({ storage: memoryStorage({ [LOCALE_STORAGE_KEY]: PSEUDO_LOCALE }) })
    expect(runtime.preference).toBe(PSEUDO_LOCALE)
  })

  it('keeps working when storage throws', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('full')
      },
      removeItem: () => {},
    }
    const runtime = make({ storage: broken })
    expect(runtime.preference).toBe('system')
    runtime.setPreference('de')
    expect(runtime.locale).toBe('de')
  })

  it('notifies listeners and updates the document on a change', () => {
    document.body.innerHTML = '<p data-i18n="demo.label"></p><button data-i18n-attr="title:demo.onlyEnglish; aria-label:demo.label"></button>'
    const runtime = make({ document })
    const listener = vi.fn()
    const stop = runtime.subscribe(listener)
    runtime.translateDom(document)
    expect(document.querySelector('p')!.textContent).toBe('Label')
    expect(document.querySelector('button')!.getAttribute('aria-label')).toBe('Label')
    runtime.setPreference('ar')
    expect(document.querySelector('p')!.textContent).toBe('تسمية')
    expect(document.querySelector('button')!.getAttribute('aria-label')).toBe('تسمية')
    expect(document.querySelector('button')!.getAttribute('title')).toBe('Only in English')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(document.documentElement.lang).toBe('ar')
    expect(document.documentElement.dir).toBe('rtl')
    stop()
    runtime.setPreference('en')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dir).toBe('ltr')
  })

  it('formats with the browser region when it shares the message language', () => {
    expect(resolveLocale('system', ['en-GB'], LOCALES)).toEqual({ messages: 'en', formatting: 'en-GB', dir: 'ltr' })
    expect(resolveLocale('system', ['fr-FR', 'de-AT'], LOCALES)).toEqual({ messages: 'de', formatting: 'de-AT', dir: 'ltr' })
    expect(resolveLocale('system', ['en', 'en-GB'], LOCALES).formatting).toBe('en-GB')
    expect(resolveLocale('system', ['fr-FR'], LOCALES)).toEqual({ messages: 'en', formatting: 'fr-FR', dir: 'ltr' })
    expect(resolveLocale('system', [], LOCALES)).toEqual({ messages: 'en', formatting: 'en', dir: 'ltr' })
    expect(resolveLocale('de', ['en-GB'], LOCALES).messages).toBe('de')
    expect(resolveLocale('xx-retired', ['de-CH'], LOCALES).messages).toBe('de')
    const runtime = make({ languages: () => ['en-GB'] })
    expect(runtime.format.date(Date.UTC(2026, 8, 5, 12), 'short')).toBe('05/09/2026')
  })
})

describe('pseudo-locale', () => {
  it('accents, brackets and lengthens messages but keeps placeholders', () => {
    expect(pseudoLocalize('Hello, {{name}}')).toMatch(/^⟦Ĥéļļó, \{\{name\}\} ~+⟧$/)
    expect(pseudoLocalize('x'.repeat(40))).toMatch(/ ~{8} ~{8}⟧$/)
    expect(pseudoLocalize('Use `first_name` as `dd/mm/yyyy`')).toMatch(/^⟦Úšé `first_name` áš `dd\/mm\/yyyy` ~+⟧$/)
    const runtime = make({ storage: memoryStorage({ [LOCALE_STORAGE_KEY]: PSEUDO_LOCALE }) })
    const text = runtime.t('demo.greeting', { name: 'Ada' })
    expect(text).toContain('Ada')
    expect(text.length).toBeGreaterThan('Hello, Ada'.length * 1.3)
    expect(runtime.formattingLocale).toBe('en')
  })
})
