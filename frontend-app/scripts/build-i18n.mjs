/**
 * Bundle the message runtime and every catalog as a classic script, and the
 * English catalogs as the classic fallback.
 * Output: frontend/js/i18n.js, frontend/js/i18n-english.js
 * Does not write frontend/vue or touch the Vue application bundle.
 */
import { readFileSync } from 'node:fs'
import { buildClassicScript } from './build-classic-script.mjs'

const license = readFileSync(new URL('../node_modules/i18next/LICENSE', import.meta.url), 'utf8').trim()

await buildClassicScript({
  entry: 'src/i18n/runtime-entry.ts',
  name: 'prksI18nRuntime',
  fileName: 'i18n.js',
  stagingName: '.i18n-build',
  banner: `/*! Bundles i18next. ${license.replaceAll('*/', '* /')} */`,
})

await buildClassicScript({
  entry: 'src/i18n/english-entry.ts',
  name: 'prksI18nEnglish',
  fileName: 'i18n-english.js',
  stagingName: '.i18n-english-build',
})
