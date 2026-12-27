import vue from '@vitejs/plugin-vue'
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js'
import type { Plugin } from 'vite'
import { configDefaults, defineConfig } from 'vitest/config'

// Maintainer build only. Production PRKS loads frontend/vue/prks-vue.js
// from the Python static root; this config never runs inside prks_app.py.
// vite-plugin-css-injected-by-js folds extracted CSS into that bundle.
// Storybook sets STORYBOOK=true before loading this file. The catalog must
// not inject CSS into the production bundle path. Avoid @types/node: this
// file is in the Vue tsconfig, and Node types are not a frontend dependency.
const storybook =
  (globalThis as { process?: { env?: { STORYBOOK?: string } } }).process?.env?.STORYBOOK === 'true'

// PRKS's Content-Security-Policy refuses inline <style> elements (style-src
// has no 'unsafe-inline'), so the bundled CSS is applied as a constructable
// stylesheet instead: CSSOM is not inline style. The plugin inlines this
// function's source into prks-vue.js, so it must stay self-contained.
// Without constructable stylesheets the components render unstyled rather
// than failing before Vue mounts; there is no inline fallback under the CSP.
export function injectPrksVueCss(cssCode: string): void {
  if (typeof CSSStyleSheet !== 'function' || !Array.isArray(document.adoptedStyleSheets)) return
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(cssCode)
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
}

// Production pages load frontend/js/i18n.js as a classic script before this
// bundle. The dev server has no such page, so it loads the same entry first.
const devMessageRuntime: Plugin = {
  name: 'prks-dev-message-runtime',
  apply: 'serve',
  transformIndexHtml: {
    order: 'pre',
    handler: (html) =>
      html.replace('<script type="module" src="/src/main.ts">', '<script type="module" src="/src/i18n/runtime-entry.ts"></script>\n    $&'),
  },
}

// A VM context in a worker thread gives each test file its own globals
// without a new process for each one, in half the time. These files need a
// process: they set the time zone, redefine `location`, use a global that Node
// does not copy into the context (ReadableStream), or compare values that come
// from Node's own realm.
const processTests = [
  'css-inject.integration.test.mjs',
  'src/api/account.test.ts',
  'src/bridge-crossings.test.ts',
  'src/features/folder-library/recently-added.test.ts',
  'src/features/processing-queue/CitationImport.test.ts',
  'src/features/processing-queue/ProcessingQueueCard.test.ts',
  'src/features/recent/projection.test.ts',
  'src/features/settings/SettingsAccountSessions.test.ts',
  'src/features/settings/SettingsBackup.test.ts',
  'src/features/settings/SettingsRemoveBrowserData.test.ts',
  'src/i18n/format.test.ts',
  'src/i18n/runtime.test.ts',
  'src/lifecycle/editor-recovery/diagnostics.test.ts',
  'src/lifecycle/editor-recovery/store.test.ts',
  'src/query/client.test.ts',
]

export default defineConfig({
  plugins: [vue(), ...(storybook ? [] : [devMessageRuntime, cssInjectedByJsPlugin({ injectCodeFunction: injectPrksVueCss })])],
  publicDir: false,
  base: '/vue/',
  build: {
    outDir: '../frontend/vue',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    modulePreload: false,
    rollupOptions: {
      output: {
        entryFileNames: 'prks-vue.js',
        chunkFileNames: 'prks-vue-[name].js',
        assetFileNames: 'prks-vue[extname]',
        codeSplitting: false,
      },
    },
  },
  server: {
    fs: {
      allow: ['..'],
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['../frontend/js/name-order.js', 'src/i18n/test-setup.ts'],
    projects: [
      {
        extends: true,
        test: {
          name: 'vm',
          pool: 'vmThreads',
          include: ['src/**/*.test.ts', 'css-inject.integration.test.mjs', 'openapi-types.integration.test.mjs'],
          exclude: [...configDefaults.exclude, ...processTests],
        },
      },
      { extends: true, test: { name: 'process', pool: 'forks', include: processTests } },
    ],
  },
})
