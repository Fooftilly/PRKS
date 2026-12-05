/**
 * Classic entry built to `frontend/js/i18n.js`. It loads before every other
 * script and installs the page's one message runtime as `prksI18n`. Under
 * Node (classic script tests) it only creates the runtime.
 */
import { bundledCatalogs } from './catalog'
import { createI18nRuntime } from './runtime'

const page = typeof document === 'undefined' ? null : document

function localStorageOrNull(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  return navigator.languages?.length ? navigator.languages : [navigator.language]
}

const runtime = createI18nRuntime({
  catalogs: bundledCatalogs(),
  storage: localStorageOrNull(),
  languages: browserLanguages,
  document: page,
})
;(globalThis as unknown as Window).prksI18n = runtime

if (page?.readyState === 'loading') {
  page.addEventListener('DOMContentLoaded', () => runtime.translateDom(page), { once: true })
} else if (page) {
  runtime.translateDom(page)
}

export default runtime
