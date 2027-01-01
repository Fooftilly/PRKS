import { describe, expect, it } from 'vitest'
import { LOCALES, SOURCE_LOCALE } from './locales'
import { bundledCatalogs } from './catalog'
import { t } from './index'

type CatalogTree = { [key: string]: string | CatalogTree }
interface CatalogModule {
  checkRepository(root?: string): string[]
  validateCatalogs(catalogs: Record<string, CatalogTree>): string[]
  renderMessageTypes(source: CatalogTree): string
  scanKeyUsage(files: string[], read: (file: string) => string, known: Set<string>): { used: Set<string>; unknown: string[] }
  posixPath(path: string): string
  repeatedMembers(text: string): string[]
  loadCatalogs(dir: string): Record<string, CatalogTree>
}

const appRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd()
const nodeUrl = 'node:url'
const { pathToFileURL } = (await import(/* @vite-ignore */ nodeUrl)) as { pathToFileURL(path: string): URL }
const catalog = (await import(/* @vite-ignore */ pathToFileURL(`${appRoot}/scripts/i18n-catalog.mjs`).href)) as CatalogModule

describe('message catalogs', () => {
  it('are valid, fully used, and match the generated types', () => {
    expect(catalog.checkRepository()).toEqual([])
  })

  it('call the notes of a file File notes', () => {
    expect(JSON.stringify(bundledCatalogs()[SOURCE_LOCALE])).not.toMatch(/research[ -]notes?/i)
  })

  it('ship a directory for every offered locale', () => {
    const shipped = Object.keys(bundledCatalogs()).sort()
    expect(shipped).toContain(SOURCE_LOCALE)
    expect(LOCALES.map((info) => info.code).sort()).toEqual(shipped)
  })

  const en = { s: { hello: 'Hello, {{name}}', items_one: '{{count}} item', items_other: '{{count}} items' } }

  it.each([
    [{ en, de: { s: { hello: 'Hallo, {{nom}}' } } }, 'de: s.hello: unknown placeholders nom'],
    [{ en, de: { s: { gone: 'Weg' } } }, 'de: s.gone: not in the en source catalog'],
    [{ en, de: { s: { items_few: '{{count}} x', items_other: '{{count}} y' } } }, 'de: s.items_few: de has no "few" plural category'],
    [{ en: { s: { items_other: '{{count}} items' } } }, 'en: s.items: missing plural form "_one"'],
    [{ en, de: { s: { items_other: '{{count}} Dateien' } } }, 'de: s.items: missing plural form "_one"'],
    [{ en: { s: { a: 'Click <b>here</b>' } } }, 'en: s.a: messages are plain text; no markup'],
    [{ en: { s: { a: 'Total {{n, number}}' } } }, 'en: s.a: placeholder {{n, number}} must be {{lowerCamelCase}} with no format or spaces'],
    [{ en: { s: { a: 'See $t(s.b)' } } }, 'en: s.a: nested $t() references are not allowed'],
    [{ en: { s: { a: '' } } }, 'en: s.a: empty message'],
    [{ en: { s: { Bad_key: 'x' } } }, 'en: s.Bad_key: key segments must be lowerCamelCase'],
    [{ en: { s: { nested: { title: 'Hello {{name}}' }, 'nested.title': 'Goodbye {{other}}' } } }, 'en: s.nested.title: key segments must be lowerCamelCase'],
    [{ en: { s: { nested: { title: 'Hello {{name}}' }, 'nested.title': 'Goodbye {{other}}' } } }, 'en: s.nested.title: duplicate key'],
    [{ en: { s: { 'a_one.b': 'x' } } }, 'en: s.a_one.b: key segments must be lowerCamelCase'],
    [{ en, de: { s: { hello: 'Hallo' } } }, 'de: s.hello: missing placeholders name'],
    [{ en: { s: { k: 'Use `first_name`' } }, de: { s: { k: 'Nutze `vorname`' } } }, 'de: s.k: code spans differ from en; keep every `literal` unchanged'],
    [{ en, 'de-de': { s: { hello: 'Hallo' } } }, 'de-de: directory is not a canonical BCP 47 tag'],
    [
      { en: { s: { k_one: '{{count}} `folder_id`', k_other: '{{count}} `folder_id`' } }, de: { s: { k_one: '{{count}} `folder_id` `folder_id`', k_other: '{{count}} Ordner' } } },
      'de: s.k_one: code spans differ from en',
    ],
  ])('reports %j', (catalogs, problem) => {
    expect(catalog.validateCatalogs(catalogs as Record<string, CatalogTree>).some((line) => line.startsWith(problem))).toBe(true)
  })

  it('accepts a translation that leaves out a whole plural group', () => {
    expect(catalog.validateCatalogs({ en, de: { s: { hello: 'Hallo, {{name}}' } } })).toEqual([])
  })

  it('finds a member name repeated in one object', () => {
    expect(catalog.repeatedMembers('{"hello":"First","hello":"Second"}')).toEqual(['hello'])
    expect(catalog.repeatedMembers('{"a":{"x":"1"},"b":{"x":"2"},"c":["a","a"],"d":"\\"a\\""}')).toEqual([])
  })

  it('rejects a catalog file that repeats a member', () => {
    const fs = (globalThis as unknown as { process: { getBuiltinModule(name: string): { mkdtempSync(prefix: string): string; mkdirSync(path: string): void; writeFileSync(path: string, text: string): void; rmSync(path: string, options: { recursive: boolean }): void } } }).process.getBuiltinModule('node:fs')
    const dir = fs.mkdtempSync(`${appRoot}/node_modules/.i18n-catalog-test-`)
    fs.mkdirSync(`${dir}/en`)
    fs.writeFileSync(`${dir}/en/s.json`, '{"hello":"First","hello":"Second"}')
    const problems = catalog.validateCatalogs(catalog.loadCatalogs(dir))
    fs.rmSync(dir, { recursive: true })
    expect(problems).toContain('en/s.json: invalid JSON (repeated member "hello")')
  })

  it('checks keys in calls with a space before the parenthesis', () => {
    const files = { 'a.js': "prksI18n.t ('s.missing')", 'b.js': "prksI18n.t('s.gone')" }
    const result = catalog.scanKeyUsage(Object.keys(files), (file) => files[file as keyof typeof files], new Set(['s.hello']))
    expect(result.unknown.join('\n')).toContain('s.missing')
    expect(result.unknown.join('\n')).toContain('s.gone')
  })

  it('compares paths in POSIX form on every platform', () => {
    expect(catalog.posixPath('C:\\PRKS\\frontend-app\\src\\i18n\\runtime.test.ts')).toBe('C:/PRKS/frontend-app/src/i18n/runtime.test.ts')
  })

  it('compares code spans per plural form, so the number of forms does not matter', () => {
    const forms = (...categories: string[]) => Object.fromEntries(categories.map((category) => [`k_${category}`, `{{count}} \`folder_id\``]))
    const catalogs = { en: { s: forms('one', 'other') }, ar: { s: forms('zero', 'one', 'two', 'few', 'many', 'other') } }
    expect(catalog.validateCatalogs(catalogs)).toEqual([])
  })

  it('reports each plural form that drops a code span', () => {
    const catalogs = {
      en: { s: { k_one: '{{count}} `folder_id`', k_other: '{{count}} `folder_id`' } },
      de: { s: { k_one: '{{count}} `folder_id` `folder_id`', k_other: '{{count}} Ordner' } },
    }
    expect(catalog.validateCatalogs(catalogs).filter((line) => line.includes('code spans'))).toEqual([
      'de: s.k_one: code spans differ from en; keep every `literal` unchanged',
      'de: s.k_other: code spans differ from en; keep every `literal` unchanged',
    ])
  })

  it('accepts a partial translation with the plural categories of its language', () => {
    const ru = { s: { items_one: '{{count}} элемент', items_few: '{{count}} элемента', items_many: '{{count}} элементов', items_other: '{{count}} элемента' } }
    expect(catalog.validateCatalogs({ en, ru })).toEqual([])
  })

  it('types parameters from the English messages', () => {
    expect(catalog.renderMessageTypes(en)).toContain("'s.hello': { name: string | number }")
    expect(catalog.renderMessageTypes(en)).toContain("'s.items': { count: number }")
  })

  it('finds unknown keys in calls and data attributes', () => {
    const known = new Set(['s.hello'])
    const files: Record<string, string> = {
      'a.ts': "t('s.hello'); t('s.missing')",
      'b.html': '<p data-i18n="s.other"></p><i data-i18n-attr="title:s.hello;aria-label:s.gone"></i>',
    }
    const { used, unknown } = catalog.scanKeyUsage(Object.keys(files), (f) => files[f]!, known)
    expect([...used]).toEqual(['s.hello'])
    expect(unknown).toEqual([
      'a.ts: unknown message key "s.missing"',
      'b.html: unknown message key "s.other"',
      'b.html: unknown message key "s.gone"',
    ])
  })

  it('types keys and parameters at compile time', () => {
    expect(t('settings.language.legend')).toBe('Language')
    expect(t('settings.language.systemDefault', { language: 'English' })).toBe('System default (English)')
    // @ts-expect-error unknown key
    expect(() => t('settings.language.nope')).toThrow(/no English message/)
    // @ts-expect-error missing parameters
    t('settings.language.systemDefault')
    // @ts-expect-error wrong parameter name
    t('settings.language.systemDefault', { lang: 'English' })
    // @ts-expect-error a message without parameters takes none
    t('settings.language.legend', { extra: 1 })
    // @ts-expect-error count must be a number
    t('editorRecovery.characters', { count: '2' })
  })
})
