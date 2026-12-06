/**
 * Message catalog checks and the generated message types.
 *
 *   node scripts/i18n-catalog.mjs --write   regenerate src/i18n/generated/messages.ts
 *   node scripts/i18n-catalog.mjs --check   fail on any catalog problem or stale types
 *
 * `src/i18n/catalog.test.ts` runs the same checks under `npm test`.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(appRoot, '..')
export const LOCALES_DIR = join(appRoot, 'src/i18n/locales')
export const GENERATED_PATH = join(appRoot, 'src/i18n/generated/messages.ts')
export const SOURCE_LOCALE = 'en'

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/
const KEY_SEGMENT = /^[a-z][A-Za-z0-9]*$/
const PLACEHOLDER = /\{\{([^}]*)\}\}/g
const PARAM_NAME = /^[a-z][A-Za-z0-9]*$/

/** `{ [locale]: { [surface]: tree } }` read from `src/i18n/locales/<locale>/<surface>.json`. */
export function loadCatalogs(dir = LOCALES_DIR) {
  const out = {}
  for (const locale of readdirSync(dir).sort()) {
    const localeDir = join(dir, locale)
    if (!statSync(localeDir).isDirectory()) continue
    out[locale] = {}
    for (const file of readdirSync(localeDir).sort()) {
      if (!file.endsWith('.json')) continue
      const surface = file.slice(0, -'.json'.length)
      const path = join(localeDir, file)
      const text = readFileSync(path, 'utf8')
      try {
        out[locale][surface] = JSON.parse(text)
        const repeated = repeatedMembers(text)
        if (repeated.length) out[locale][surface] = { __invalid: `repeated member ${repeated.map((name) => JSON.stringify(name)).join(', ')}` }
      } catch (error) {
        out[locale][surface] = { __invalid: String(error) }
      }
    }
  }
  return out
}

/** Member names that occur twice in one object of valid JSON text: `JSON.parse` keeps only the last. */
export function repeatedMembers(text) {
  const objects = []
  const repeated = []
  let expectName = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let end = i + 1
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1
      const top = objects[objects.length - 1]
      if (expectName && top) {
        const name = JSON.parse(text.slice(i, end + 1))
        if (top.has(name)) repeated.push(name)
        top.add(name)
        expectName = false
      }
      i = end
    } else if (c === '{') {
      objects.push(new Set())
      expectName = true
    } else if (c === '[') {
      objects.push(null)
    } else if (c === '}' || c === ']') {
      objects.pop()
    } else if (c === ',') {
      expectName = objects[objects.length - 1] instanceof Set
    }
  }
  return repeated
}

/**
 * Flat `[key, message, segments]` triples, depth-first. `segments` keeps the raw property names,
 * so a dotted name is not mistaken for nesting. Non-string, non-object leaves are reported by `validateCatalogs`.
 */
function flatten(tree, prefix = [], out = []) {
  for (const [key, value] of Object.entries(tree)) {
    const segments = [...prefix, key]
    if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, segments, out)
    else out.push([segments.join('.'), value, segments])
  }
  return out
}

const CODE_SPAN = /`[^`]*`/g

/** Backtick spans are machine literals (JSON keys, date syntax, URLs): every translation keeps them unchanged. */
function codeSpansOf(text) {
  return typeof text === 'string' ? (text.match(CODE_SPAN) ?? []).sort((a, b) => (a < b ? -1 : 1)).join('\0') : ''
}

/**
 * Forms whose code spans differ from the source form they translate. A plural
 * category the source lacks translates the source's `_other`.
 */
function codeSpanMismatches(entry, sourceEntry) {
  if (!entry.forms.size) return codeSpansOf(entry.plain) === codeSpansOf(sourceEntry.plain) ? [] : ['']
  return [...entry.forms]
    .filter(([category, text]) => codeSpansOf(text) !== codeSpansOf(sourceEntry.forms.get(category) ?? sourceEntry.forms.get('other')))
    .map(([category]) => `_${category}`)
}

function placeholders(message) {
  return [...message.matchAll(PLACEHOLDER)].map((m) => m[1])
}

/**
 * One locale's messages grouped by message key: a plural message's forms
 * (`key_one`, `key_other`) share their base key.
 */
export function messagesOf(catalog) {
  const messages = new Map()
  for (const [path, value] of flatten(catalog)) {
    const plural = PLURAL_SUFFIX.exec(path)
    const key = plural ? path.slice(0, -plural[0].length) : path
    const entry = messages.get(key) ?? { forms: new Map(), plain: undefined }
    if (plural) entry.forms.set(plural[1], value)
    else entry.plain = value
    messages.set(key, entry)
  }
  return messages
}

/** The parameter names a message takes; a plural message always takes `count`. */
export function paramsOf(entry) {
  const names = new Set()
  const texts = entry.forms.size ? [...entry.forms.values()] : [entry.plain]
  for (const text of texts) if (typeof text === 'string') for (const name of placeholders(text)) names.add(name.trim())
  if (entry.forms.size) names.add('count')
  return [...names].sort((a, b) => (a < b ? -1 : 1))
}

/** Every problem in the catalogs, as readable lines. Empty means valid. */
export function validateCatalogs(catalogs) {
  const problems = []
  const source = catalogs[SOURCE_LOCALE]
  if (!source) return [`the ${SOURCE_LOCALE} source catalog is missing`]
  const sourceMessages = messagesOf(source)

  for (const [locale, catalog] of Object.entries(catalogs)) {
    try {
      if (Intl.getCanonicalLocales(locale)[0] !== locale) problems.push(`${locale}: directory is not a canonical BCP 47 tag`)
    } catch {
      problems.push(`${locale}: directory is not a BCP 47 tag`)
      continue
    }
    const categories = new Set(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
    for (const [surface, tree] of Object.entries(catalog)) {
      if (!KEY_SEGMENT.test(surface)) problems.push(`${locale}/${surface}.json: file name must be a lowerCamelCase key segment`)
      if (tree && typeof tree === 'object' && '__invalid' in tree) {
        problems.push(`${locale}/${surface}.json: invalid JSON (${tree.__invalid})`)
        continue
      }
      if (locale !== SOURCE_LOCALE && !(surface in source)) problems.push(`${locale}/${surface}.json: no matching ${SOURCE_LOCALE} file`)
    }
    const seen = new Set()
    for (const [path, value, raw] of flatten(catalog)) {
      const segments = [...raw.slice(0, -1), raw[raw.length - 1].replace(PLURAL_SUFFIX, '')]
      if (!segments.every((segment) => KEY_SEGMENT.test(segment))) problems.push(`${locale}: ${path}: key segments must be lowerCamelCase`)
      if (seen.has(path)) problems.push(`${locale}: ${path}: duplicate key`)
      seen.add(path)
      if (typeof value !== 'string') {
        problems.push(`${locale}: ${path}: a message must be a string`)
        continue
      }
      if (!value.trim()) problems.push(`${locale}: ${path}: empty message`)
      if (/<[A-Za-z/!]/.test(value)) problems.push(`${locale}: ${path}: messages are plain text; no markup`)
      if (value.includes('$t(')) problems.push(`${locale}: ${path}: nested $t() references are not allowed`)
      for (const name of placeholders(value)) {
        if (!PARAM_NAME.test(name.trim()) || name !== name.trim()) {
          problems.push(`${locale}: ${path}: placeholder {{${name}}} must be {{lowerCamelCase}} with no format or spaces`)
        }
      }
      if (value.replace(PLACEHOLDER, '').match(/\{\{|\}\}/)) problems.push(`${locale}: ${path}: unbalanced {{ }}`)
    }
    for (const [key, entry] of messagesOf(catalog)) {
      if (entry.forms.size && entry.plain !== undefined) problems.push(`${locale}: ${key}: both a plain message and plural forms`)
      if (entry.forms.size) {
        for (const category of entry.forms.keys()) {
          if (!categories.has(category)) problems.push(`${locale}: ${key}_${category}: ${locale} has no "${category}" plural category`)
        }
        if (!entry.forms.has('other')) problems.push(`${locale}: ${key}: plural forms need "_other"`)
        // A partial group would pick a wrong form; leaving the whole group out falls back to English.
        for (const category of categories) {
          if (!entry.forms.has(category)) problems.push(`${locale}: ${key}: missing plural form "_${category}"`)
        }
      }
      if (locale === SOURCE_LOCALE) continue
      const sourceEntry = sourceMessages.get(key)
      if (!sourceEntry) {
        problems.push(`${locale}: ${key}: not in the ${SOURCE_LOCALE} source catalog`)
        continue
      }
      if (Boolean(sourceEntry.forms.size) !== Boolean(entry.forms.size)) {
        problems.push(`${locale}: ${key}: plural shape differs from ${SOURCE_LOCALE}`)
      }
      const expected = paramsOf(sourceEntry).join(', ')
      const actual = paramsOf(entry)
      const unknown = actual.filter((name) => !paramsOf(sourceEntry).includes(name))
      if (unknown.length) problems.push(`${locale}: ${key}: unknown placeholders ${unknown.join(', ')} (source has: ${expected || 'none'})`)
      const missing = paramsOf(sourceEntry).filter((name) => !actual.includes(name))
      if (missing.length) problems.push(`${locale}: ${key}: missing placeholders ${missing.join(', ')}`)
      if (Boolean(sourceEntry.forms.size) === Boolean(entry.forms.size)) {
        for (const form of codeSpanMismatches(entry, sourceEntry)) {
          problems.push(`${locale}: ${key}${form}: code spans differ from ${SOURCE_LOCALE}; keep every \`literal\` unchanged`)
        }
      }
    }
  }
  return problems
}

function quote(key) {
  return `'${key}'`
}

/** The text of `src/i18n/generated/messages.ts` for the source catalog. */
export function renderMessageTypes(source) {
  const lines = [
    '// Generated by `npm run i18n:types` from src/i18n/locales/en/*.json. Do not edit.',
    '',
    '/** Every message key and the parameters it takes. `never` means no parameters. */',
    'export interface MessageParams {',
  ]
  for (const [key, entry] of [...messagesOf(source)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const params = paramsOf(entry)
    if (!params.length) {
      lines.push(`  ${quote(key)}: never`)
      continue
    }
    const fields = params.map((name) => `${name}: ${name === 'count' && entry.forms.size ? 'number' : 'string | number'}`)
    lines.push(`  ${quote(key)}: { ${fields.join('; ')} }`)
  }
  lines.push('}', '')
  return lines.join('\n')
}

function walk(dir, accept, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, accept, out)
    else if (accept(path)) out.push(path)
  }
  return out
}

export function posixPath(path) {
  return path.split('\\').join('/')
}

/** Files that may name message keys, relative to the repository root. */
export function keyUsageFiles(root = repoRoot) {
  const app = walk(join(root, 'frontend-app/src'), (p) => /\.(ts|vue)$/.test(p) && !posixPath(p).includes('/src/i18n/'))
  const classic = walk(join(root, 'frontend/js'), (p) => p.endsWith('.js') && !posixPath(p).endsWith('/js/i18n.js') && !posixPath(p).endsWith('/js/i18n-english.js'))
  const pages = ['frontend/index.html', 'frontend/setup.html'].map((p) => join(root, p)).filter(existsSync)
  return [...app, ...classic, ...pages].map((p) => posixPath(relative(root, p)))
}

const CALL_KEY = /\b(?:t|prksT|prksTHtml|\$t)\s*\(\s*(['"`])([^'"`$]+)\1/g
const DATA_TEXT = /data-i18n=["']([^"']+)["']/g
const DATA_ATTR = /data-i18n-attr=["']([^"']+)["']/g
const QUOTED = /(['"`])([a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)+)\1/g

/**
 * Keys named in source: `t('…')` calls and `data-i18n` attributes must name
 * a source message; any quoted literal equal to a key counts as a use, so a
 * typed lookup table of keys keeps its keys alive.
 */
export function scanKeyUsage(files, read, known) {
  const used = new Set()
  const unknown = []
  for (const file of files) {
    const text = read(file)
    const named = []
    for (const m of text.matchAll(CALL_KEY)) named.push(m[2])
    for (const m of text.matchAll(DATA_TEXT)) named.push(m[1])
    for (const m of text.matchAll(DATA_ATTR)) {
      for (const entry of m[1].split(';')) {
        const key = entry.split(':')[1]?.trim()
        if (key) named.push(key)
      }
    }
    for (const key of named) {
      if (known.has(key)) used.add(key)
      else unknown.push(`${file}: unknown message key "${key}"`)
    }
    for (const m of text.matchAll(QUOTED)) if (known.has(m[2])) used.add(m[2])
  }
  return { used, unknown }
}

/** All catalog and usage problems for the repository. */
export function checkRepository(root = repoRoot) {
  const catalogs = loadCatalogs(join(root, 'frontend-app/src/i18n/locales'))
  const problems = validateCatalogs(catalogs)
  const source = catalogs[SOURCE_LOCALE] ?? {}
  const known = new Set(messagesOf(source).keys())
  const { used, unknown } = scanKeyUsage(keyUsageFiles(root), (f) => readFileSync(join(root, f), 'utf8'), known)
  problems.push(...unknown)
  for (const key of known) if (!used.has(key)) problems.push(`unused message key "${key}": delete it or use it`)
  const generatedPath = join(root, 'frontend-app/src/i18n/generated/messages.ts')
  const expected = renderMessageTypes(source)
  if (!existsSync(generatedPath) || readFileSync(generatedPath, 'utf8') !== expected) {
    problems.push('src/i18n/generated/messages.ts is stale: run `npm run i18n:types`')
  }
  return problems
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--write')) {
    const catalogs = loadCatalogs()
    const problems = validateCatalogs(catalogs)
    if (problems.length) {
      console.error(problems.join('\n'))
      process.exit(1)
    }
    writeFileSync(GENERATED_PATH, renderMessageTypes(catalogs[SOURCE_LOCALE]))
  } else {
    const problems = checkRepository()
    if (problems.length) {
      console.error(problems.join('\n'))
      process.exit(1)
    }
  }
}
