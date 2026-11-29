import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

// Vitest rewrites import.meta.url to /@fs/ URLs; the test process runs in frontend-app.
const vueRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd()
const repoRoot = `${vueRoot}/..`
const ruleId = 'prks-io/single-io-owner'

const forbidden: [string, string][] = [
  ["fetch('/api/works')", 'fetch'],
  ["globalThis.fetch('/api/works')", 'fetch'],
  ["window['fetch']('/api/works')", 'fetch'],
  ["self.fetch('/api/works')", 'fetch'],
  ["const g = globalThis; g.fetch('/api/works')", 'fetch'],
  ["(function (root) { root.fetch('/api/works') })(typeof window !== 'undefined' ? window : globalThis)", 'fetch'],
  ['const f = fetch', 'fetch'],
  ['new XMLHttpRequest()', 'XMLHttpRequest'],
  ['new window.XMLHttpRequest()', 'XMLHttpRequest'],
  ["indexedDB.open('prks')", 'indexedDB'],
  ["globalThis.indexedDB.open('prks')", 'indexedDB'],
  ["(function (root) { root.indexedDB.open('prks') })(window)", 'indexedDB'],
  ["navigator.locks.request('prks', () => {})", 'navigator.locks'],
  ["window.navigator.locks.request('prks', () => {})", 'navigator.locks'],
  ["const nav = typeof navigator !== 'undefined' ? navigator : null; nav.locks.query()", 'navigator.locks'],
  ["const { fetch: request } = globalThis; request('/api/works')", 'fetch'],
  ["const { indexedDB: db } = window; db.open('prks')", 'indexedDB'],
  ["const { locks } = navigator; locks.request('prks', () => {})", 'navigator.locks'],
  ["const { navigator: { locks } } = window; locks.query()", 'navigator.locks'],
  ["const { window: { XMLHttpRequest: Xhr } } = globalThis; new Xhr()", 'XMLHttpRequest'],
  ["(function (root) { const { fetch: f = null } = root; f('/api/works') })(self)", 'fetch'],
  ["let f; ({ fetch: f } = globalThis)", 'fetch'],
  ["const { navigator: nav } = window; nav.locks.request('prks', () => {})", 'navigator.locks'],
  ["const { window: g } = globalThis; g.fetch('/api/works')", 'fetch'],
  ["const { window: { navigator: nav = null } } = globalThis; nav.locks.query()", 'navigator.locks'],
  ["let nav = {}; nav = navigator; nav.locks.query()", 'navigator.locks'],
  ["let g = null; g = globalThis; g.fetch('/api/works')", 'fetch'],
  ["let nav; ({ navigator: nav } = window); nav.locks.query()", 'navigator.locks'],
  ["let g; ({ window: g } = globalThis); g.fetch('/api/works')", 'fetch'],
  ["const { nav = navigator } = {}; nav.locks.query()", 'navigator.locks'],
  ["const { g: { h } = { h: 1 }, w = window } = {}; w.fetch('/api/works')", 'fetch'],
  ["const { fetch: f } = {}, { fetch: g = null } = globalThis", 'fetch'],
  ["nav.locks.query(); var nav = navigator", 'navigator.locks'],
  ["var nav = {}; var nav = navigator; nav.locks.query()", 'navigator.locks'],
  ["let nav = null; nav ||= navigator; nav.locks.query()", 'navigator.locks'],
  ["let nav = null; nav ??= navigator; nav.locks.query()", 'navigator.locks'],
  ["function lock(nav = navigator) { return nav.locks.query() }", 'navigator.locks'],
  ["function load({ fetch: f } = globalThis) { return f }", 'fetch'],
  ["(function ({ navigator: nav }) { nav.locks.query() })(window)", 'navigator.locks'],
  ["(function (nav = null) { nav.locks.query() })(navigator)", 'navigator.locks'],
  ["const host = typeof navigator === 'undefined' ? globalThis : navigator; host.locks?.query()", 'navigator.locks'],
  ["const { locks } = typeof navigator === 'undefined' ? globalThis : navigator", 'navigator.locks'],
  ["(function ({ fetch: request } = {}) { request('/api/works') })(window)", 'fetch'],
  ["(({ navigator: { locks } } = {}) => locks.query())(globalThis)", 'navigator.locks'],
  ["var a = b || window; var b = a; const host = useNavigator ? a.navigator : b; host.fetch?.('/api/works')", 'fetch'],
  ["var b = a; var a = b || window; const host = useNavigator ? b.navigator : a; host.fetch?.('/api/works')", 'fetch'],
  ["var a = b; var b = c; var c = a || window; const host = useNavigator ? a.navigator : c; host.fetch('/api/works')", 'fetch'],
  ["var a = b || window; var b = a; const { navigator: host } = b; host.locks.query()", 'navigator.locks'],
  ["const n0 = window; const n1 = n0; const n2 = n1; const n3 = n2; const n4 = n3; const n5 = n4; const n6 = n5; const n7 = n6; n7.fetch('/a')", 'fetch'],
]

const allowed = [
  "const api = { fetch() {} }; api.fetch('/api/works')",
  "function fetch(url) { return url } fetch('/api/works')",
  "function load(fetchImpl) { return fetchImpl('/api/works') }",
  "const options = { indexedDB: null }; options.indexedDB",
  "const lock = { locks: [] }; lock.locks.length",
  "(function (root) { root.fetch('/api/works') })({ fetch() {} })",
  "const api = { fetch() {}, indexedDB: null, locks: [] }; const { fetch: request, indexedDB, locks } = api",
  "const nav = { locks: [] }; const { locks } = nav",
  "const { navigator: { locks } } = { navigator: { locks: [] } }",
  "const { document } = window; const { fetch } = document",
  "const { navigator: nav } = { navigator: { locks: [] } }; nav.locks.length",
  "const { window: g } = { window: { fetch() {} } }; g.fetch('/api/works')",
  "const { document: d } = window; d.fetch",
  "let nav = {}; nav = { locks: [] }; nav.locks.length",
  "let nav; ({ navigator: nav } = { navigator: { locks: [] } }); nav.locks.length",
  "let g; ({ window: g } = { window: { fetch() {} } }); g.fetch('/api/works')",
  "const { nav = { locks: [] } } = {}; nav.locks.length",
  "function lock(nav = { locks: [] }) { return nav.locks.length }",
  "let nav = null; nav ||= { locks: [] }; nav.locks.length",
  "(function ({ navigator: nav }) { nav.locks.length })({ navigator: { locks: [] } })",
  "(function ({ fetch: request } = {}) { request('/api/works') })({ fetch() {} })",
  "var a = b || { fetch() {}, navigator: { fetch() {}, locks: { query() {} } } }; var b = a; const host = useNavigator ? a.navigator : b; host.fetch?.('/api/works')",
  "var b = a; var a = b || { fetch() {}, navigator: { fetch() {}, locks: { query() {} } } }; const host = useNavigator ? b.navigator : a; host.fetch?.('/api/works')",
  "var a = b; var b = c; var c = a || { fetch() {}, navigator: { fetch() {}, locks: { query() {} } } }; const host = useNavigator ? a.navigator : c; host.fetch('/api/works')",
  "var a = b || { fetch() {}, navigator: { fetch() {}, locks: { query() {} } } }; var b = a; const { navigator: host } = b; host.locks.query()",
]

async function violations(eslint: ESLint, filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath })
  // A fixture that does not parse tests nothing.
  expect(result.messages.filter((message) => message.fatal || message.ruleId === 'vue/no-parsing-error'),
    `${filePath}: ${code}`).toEqual([])
  return result.messages.filter((message) => message.ruleId === ruleId)
}

async function expectForbidden(eslint: ESLint, filePath: string, code: string, api: string) {
  const found = await violations(eslint, filePath, code)
  expect(found, `${filePath}: ${code}`).toHaveLength(1)
  expect(found[0]?.message).toContain(`${api} has one owner`)
}

async function expectAllowed(eslint: ESLint, filePath: string, code: string) {
  expect(await violations(eslint, filePath, code), `${filePath}: ${code}`).toHaveLength(0)
}

const classic = () => new ESLint({ cwd: repoRoot, overrideConfigFile: `${repoRoot}/eslint.config.mjs` })
const vue = () => new ESLint({ cwd: vueRoot, overrideConfigFile: `${vueRoot}/eslint.config.js` })

describe('single browser I/O owner ESLint guard (#1467)', () => {
  it('rejects network, IndexedDB and Web Locks use in a Vue feature module', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/session.ts`
    for (const [code, api] of forbidden) await expectForbidden(eslint, file, code, api)
    for (const code of allowed) await expectAllowed(eslint, file, code)
  })

  it('applies to Vue single-file component scripts', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/Fixture.vue`
    await expectForbidden(eslint, file, '<script setup lang="ts">\nfetch("/api/works")\n</script>', 'fetch')
  })

  it('follows script setup aliases into Vue templates', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/Fixture.vue`
    const sfc = (script: string, template: string) =>
      `<script setup lang="ts">\n${script}\n</script>\n<template>\n${template}\n</template>\n`
    await expectForbidden(eslint, file, sfc('const browser = window', `<button @click="browser.fetch('/api/works')">x</button>`), 'fetch')
    await expectForbidden(eslint, file, sfc('const nav = navigator', '<button @click="nav.locks.query()">x</button>'), 'navigator.locks')
    await expectForbidden(eslint, file, sfc('const g = globalThis', '<button @click="g.navigator.locks.query()">x</button>'), 'navigator.locks')
    await expectForbidden(eslint, file, sfc('const browser = window', '<p>{{ browser.indexedDB }}</p>'), 'indexedDB')
    await expectForbidden(eslint, file, sfc('const browser = window\nconst items = [1]',
      `<div><i v-for="browser in items" :key="browser" /><button @click="browser.fetch('/x')">x</button></div>`), 'fetch')
    const nav = 'const nav = navigator'
    const localNav = 'const nav = { locks: { query() {} } }'
    for (const expr of [
      '(({ locks }) => locks.query())(nav)',
      '(({ locks } = {}) => locks.query())(nav)',
      '((n) => n.locks.query())(nav)',
      '(({ locks } = nav) => locks.query())()',
      '({ locks: picked } = nav)',
      '() => { const { locks } = nav; locks.query() }',
      '() => { const n = nav; n.locks.query() }',
      '() => { let n; n = nav; n.locks.query() }',
      '() => { const { d: n = nav } = {}; n.locks.query() }',
      '() => { function f(n = nav) { n.locks.query() } f() }',
      // Inline handler statements: Vue wraps them in no function.
      'const n = nav; n.locks.query()',
      'const { locks } = nav; locks.query()',
      'let n; n = nav; n.locks.query()',
      'var n = nav; n.locks.query()',
    ]) {
      await expectForbidden(eslint, file, sfc(nav, `<button @click="${expr}">x</button>`), 'navigator.locks')
      await expectAllowed(eslint, file, sfc(localNav, `<button @click="${expr}">x</button>`))
    }
    // `var` binds in its function; `let` and `const` bind in their block.
    await expectForbidden(eslint, file,
      sfc(nav, '<button @click="() => { var n = nav; { var n; n.locks.query() } }">x</button>'), 'navigator.locks')
    await expectAllowed(eslint, file,
      sfc(nav, '<button @click="() => { const n = { locks: [] }; { const n = nav; void n } return n.locks.length }">x</button>'))
    await expectForbidden(eslint, file,
      sfc(nav, '<button @click="() => { let n = { locks: [] }; [1].forEach(() => { n = nav }); n.locks.query() }">x</button>'),
      'navigator.locks')
    // Loop heads, catch parameters, classes and function declarations scope like script code.
    await expectForbidden(eslint, file,
      sfc(nav, '<button @click="() => { for (let n = nav; ;) { n.locks.query(); break } }">x</button>'), 'navigator.locks')
    await expectAllowed(eslint, file,
      sfc(nav, '<button @click="() => { for (let n = { locks: [] }; ;) { n.locks.length; break } }">x</button>'))
    for (const shadow of [
      'try { void 0 } catch (n) { n.locks.query() }',
      'for (const n of [{ locks: [] }]) { n.locks.length }',
      'for (const n in { locks: 1 }) { n.length }',
      '{ class n { static locks = [] } n.locks.length }',
      '{ function n() {} n.locks }',
    ]) {
      await expectAllowed(eslint, file, sfc(nav, `<button @click="() => { const n = nav; ${shadow} }">x</button>`))
    }
    // A template local hides a script alias of the same name.
    await expectAllowed(eslint, file, sfc(nav, `<button @click="() => { const nav = { locks: [] }; nav.locks.length }">x</button>`))
    await expectForbidden(eslint, file,
      sfc(nav, `<button @click="() => { { const nav = { locks: [] } } nav.locks.query() }">x</button>`), 'navigator.locks')
    // Vue templates never reach browser globals such as navigator or fetch.
    await expectAllowed(eslint, file, sfc('', '<button @click="navigator.locks.query()">x</button>'))
    await expectAllowed(eslint, file, sfc('const browser = { fetch() {} }', `<button @click="browser.fetch('/api/works')">x</button>`))
    await expectAllowed(eslint, file, sfc('const browser = window\nconst items = [{ fetch() {} }]',
      `<button v-for="browser in items" :key="1" @click="browser.fetch('/x')">x</button>`))
    await expectAllowed(eslint, file, sfc('const browser = window',
      `<Comp v-slot="{ browser }"><button @click="browser.fetch('/x')">x</button></Comp>`))
  })

  it('decodes character references in template expressions like Vue does', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/Fixture.vue`
    const script = 'const nav = navigator\nconst loc = { locks: { query() {} } }\nconst ok = true\nconst items = [loc]'
    const sfc = (template: string) => `<script setup lang="ts">\n${script}\n</script>\n<template>\n${template}\n</template>\n`
    const btn = (expr: string) => `<button @click="${expr}">x</button>`
    for (const [positive, negative] of [
      ['() => { const n = ok &amp;&amp; nav; n.locks.query() }', '() => { const nav = ok &amp;&amp; loc; nav.locks.query() }'],
      ['() => { const n = nav; n.locks.request(&quot;k&quot;, () => {}) }', '() => { const nav = loc; nav.locks.request(&quot;k&quot;) }'],
      ['() => { for (let i = 0, n = nav; i &lt; 1; i++) n.locks.query() }',
        '() => { for (let i = 0, nav = loc; i &lt; 1; i++) nav.locks.query() }'],
      ['(({ locks }) => ok &amp;&amp; locks.query())(nav)', '(({ nav }) => ok &amp;&amp; nav.locks.query())({ nav: loc })'],
      ['const n = nav; ok &amp;&amp; n.locks.query()', 'const nav = loc; ok &amp;&amp; nav.locks.query()'],
      ['() => { const n = nav; ok &#38;&#x26; n.locks.query() }', '() => { const nav = loc; ok &#38;&#x26; nav.locks.query() }'],
    ]) {
      await expectForbidden(eslint, file, sfc(btn(positive)), 'navigator.locks')
      await expectAllowed(eslint, file, sfc(btn(negative)))
    }
    await expectAllowed(eslint, file, sfc('<button v-for="nav in items" :key="1" @click="ok &amp;&amp; nav.locks.query()">x</button>'))
    await expectForbidden(eslint, file,
      sfc('<button v-for="item in items" :key="1" @click="() => { const n = ok &amp;&amp; nav; n.locks.query() }">x</button>'),
      'navigator.locks')
  })

  it('analyzes v-for and slot-scope expressions', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/Fixture.vue`
    const script = 'const nav = navigator\nconst loc = { locks: { query() {} } }\nconst ok = true\nconst items = [loc]'
    const sfc = (template: string) => `<script setup lang="ts">\n${script}\n</script>\n<template>\n${template}\n</template>\n`
    const iterator = (body: string) => `<div v-for="item in (() => { ${body}; return [1] })()" :key="item" />`
    for (const [positive, negatives] of [
      [iterator('const n = nav; n.locks.query()'),
        [iterator('const n = loc; n.locks.query()'), iterator('const nav = loc; nav.locks.query()')]],
      ['<div v-for="item in ok &amp;&amp; nav.locks" :key="1" />', ['<div v-for="item in ok &amp;&amp; loc.locks" :key="1" />']],
      ['<div v-for="({ a = nav.locks }) in items" :key="1" />',
        ['<div v-for="({ a = loc.locks }) in items" :key="1" />', '<div v-for="({ nav, a = nav.locks }) in items" :key="1" />']],
      ['<div v-for="({ locks } = nav, i) of items" :key="i" />', ['<div v-for="({ locks } = loc, i) of items" :key="i" />']],
      ['<div v-for="(, key) in items" :key="key">{{ nav.locks }}</div>',
        ['<div v-for="(, key) in items" :key="key" />', '<div v-for="(item, , index) in items" :key="index" />',
          '<div v-for="(, key, index) in items" :key="index" />', '<div v-for="(, nav) in items" :key="1">{{ nav.locks }}</div>']],
      ['<div v-for="(, key, i = nav.locks) in items" :key="key" />',
        ['<div v-for="(, key, i = loc.locks) in items" :key="key" />', '<div v-for="(, nav, i = nav.locks) in items" :key="1" />']],
      ['<my-list v-slot="{ a = nav.locks }">x</my-list>',
        ['<my-list v-slot="{ a = loc.locks }">x</my-list>', '<my-list v-slot="{ nav, a = nav.locks }">x</my-list>']],
      ['<my-list><template #row="{ item = (() => { const n = nav; return n.locks })() }">x</template></my-list>',
        ['<my-list><template #row="{ item = (() => { const n = loc; return n.locks })() }">x</template></my-list>']],
      ['<my-list><div slot-scope="{ a = nav.locks }">x</div></my-list>', ['<my-list><div slot-scope="{ a = loc.locks }">x</div></my-list>']],
    ] as [string, string[]][]) {
      await expectForbidden(eslint, file, sfc(positive), 'navigator.locks')
      for (const negative of negatives) await expectAllowed(eslint, file, sfc(negative))
    }
    // A loop variable shadows the script binding in later expressions.
    await expectAllowed(eslint, file, sfc('<div v-for="nav in items" :key="1" @click="nav.locks.query()">{{ nav.locks }}</div>'))
    await expectAllowed(eslint, file, sfc('<my-list v-slot="{ nav }">{{ nav.locks }}</my-list>'))
  })

  it('keeps an ampersand literal where Vue does', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/Fixture.vue`
    const script = 'const nav = navigator\nconst loc = { locks: { query() {} } }\nconst ok = true'
    const sfc = (template: string) => `<script setup lang="ts">\n${script}\n</script>\n<template>\n${template}\n</template>\n`
    // No name matches, or (in an attribute) a name without `;` is followed by an alphanumeric or `=`.
    for (const text of ["'/search?q=books&page=2'", "'&page=2'", "'&x'", "'& '", "'a&b'", "'?a=1&notify=1'"]) {
      await expectForbidden(eslint, file, sfc(`<button @click="() => { const n = nav; n.locks.request(${text}) }">x</button>`),
        'navigator.locks')
      await expectAllowed(eslint, file, sfc(`<button @click="() => { const n = loc; n.locks.query(${text}) }">x</button>`))
      await expectAllowed(eslint, file, sfc(`<a :title="ok && ${text}">x</a>`))
    }
    for (const text of ["'/search?q=books&page=2'", "'&x'", "'& '", "'a&b'"]) {
      await expectAllowed(eslint, file, sfc(`<p>{{ loc.locks.query(${text}) }}</p>`))
      await expectForbidden(eslint, file, sfc(`<p>{{ nav.locks.query(${text}) }}</p>`), 'navigator.locks')
    }
  })

  it('uses the named references of the installed Vue template parser', async () => {
    // The specifiers are variables because this package has no Node types.
    const load = (specifier: string) => import(/* @vite-ignore */ specifier)
    const fs = 'node:fs/promises'
    const { readFile } = await load(fs) as { readFile(path: string, encoding: string): Promise<string> }
    const { LEGACY_NAMES, SEMICOLON_NAMES } = await load(`${repoRoot}/scripts/ci/html_entity_names.mjs`) as
      { LEGACY_NAMES: string[], SEMICOLON_NAMES: string[] }
    const parser = await readFile(`${vueRoot}/node_modules/vue-eslint-parser/dist/index.cjs`, 'utf8')
    const start = parser.indexOf('const entitySets = [')
    const table = parser.slice(start, parser.indexOf('\n];', start))
    const names = [...table.matchAll(/"([A-Za-z0-9]+;?)":\s*\[/g)].map((match) => match[1] ?? '')
    expect(start).toBeGreaterThan(0)
    expect([...SEMICOLON_NAMES.map((name) => `${name};`), ...LEGACY_NAMES].sort()).toEqual(names.sort())
  })

  it('reports a template expression it cannot analyze', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/Fixture.vue`
    const sfc = (expr: string) => '<script setup lang="ts">\nconst nav = navigator\nconst loc = { locks: [] }\nconst ok = true\n' +
      `</script>\n<template>\n<button @click="${expr}">x</button>\n</template>\n`
    // References this rule does not decode exactly as Vue does fail closed.
    for (const expr of [
      '() => { const n = ok &AMP;&AMP; loc; n.locks.length }',
      // Vue reads `&NewLine;` as a line break, so the declaration is code, not comment text.
      '() => { // c&NewLine;const n = nav; n.locks.query()\n}',
      '() => { // c&NewLine;const n = loc; n.locks.length\n}',
      '() => { const n = ok &amp&amp; nav; n.locks.query() }',
      "() => { const n = nav; n.locks.request('&lsquo;k') }",
      "() => { const n = nav; n.locks.request('&#233;') }",
      '() => { const&Tab;n = nav; n.locks.query() }',
      "() => { const n = loc; n.locks.length + '&not' }",    ]) {
      const found = await violations(eslint, file, sfc(expr))
      expect(found.some((message) => message.message.includes('cannot analyze this template expression')), expr).toBe(true)
    }
  })

  it('rejects the same use in a classic JavaScript component', async () => {
    const eslint = classic()
    const file = `${repoRoot}/frontend/js/components/io-owner-fixture.js`
    for (const [code, api] of forbidden) await expectForbidden(eslint, file, code, api)
    for (const code of allowed) await expectAllowed(eslint, file, code)
  })

  it('allows an owner only the APIs it owns', async () => {
    const eslint = vue()
    await expectAllowed(eslint, `${vueRoot}/src/api/http.ts`, "fetch('/api/works'); new XMLHttpRequest()")
    await expectForbidden(eslint, `${vueRoot}/src/api/http.ts`, "indexedDB.open('prks')", 'indexedDB')
    await expectAllowed(eslint, `${vueRoot}/src/features/citations/engine.ts`, "fetch('/csl/apa.csl')")
    await expectForbidden(eslint, `${vueRoot}/src/features/citations/engine.ts`, 'new XMLHttpRequest()', 'XMLHttpRequest')

    const legacy = classic()
    await expectAllowed(legacy, `${repoRoot}/frontend/js/api.js`, "fetch('/api/client-errors', { keepalive: true })")
    await expectForbidden(legacy, `${repoRoot}/frontend/js/api.js`, "indexedDB.open('prks')", 'indexedDB')
    await expectAllowed(legacy, `${repoRoot}/frontend/js/local-store.js`, "indexedDB.open('prks')")
    await expectForbidden(legacy, `${repoRoot}/frontend/js/local-store.js`, "fetch('/api/works')", 'fetch')
  })

  it('keeps each config to its own owners', async () => {
    const config = await classic().calculateConfigForFile(`${repoRoot}/frontend-app/src/api/http.ts`)
    expect(config?.rules?.[ruleId]).toBeUndefined()
  })

  it('ignores type-only names and ends cyclic aliases', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/session.ts`
    await expectAllowed(eslint, file, 'type Fetch = typeof fetch; export const none: Fetch | null = null')
    await expectAllowed(eslint, file, 'type Xhr = typeof window.XMLHttpRequest; export const none: Xhr | null = null')
    await expectForbidden(eslint, file, "var a = a?.window || window; a.fetch('/api/works')", 'fetch')
    await expectForbidden(classic(), `${repoRoot}/frontend/js/components/io-owner-fixture.js`,
      "var a = a && a.window || window; a.fetch('/api/works')", 'fetch')
  })

  it('follows IIFE callees through TypeScript wrappers', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/session.ts`
    await expectForbidden(eslint, file, '((function (n) { n.locks.query() }) as any)(navigator)', 'navigator.locks')
    await expectForbidden(eslint, file, '((n: any) => n.locks.query())!(navigator)', 'navigator.locks')
    await expectForbidden(eslint, file, '(((n: any) => n.locks.query()) satisfies unknown as any)(navigator)', 'navigator.locks')
    await expectAllowed(eslint, file, '((function (n) { n.locks.query() }) as any)({ locks: { query() {} } })')
  })

  it('ends long and self-referencing alias chains', async () => {
    const eslint = vue()
    const file = `${vueRoot}/src/features/io-owner-fixture/session.ts`
    const writes = Array.from({ length: 12 }, () => 'x = x || x || x;').join(' ')
    await expectForbidden(eslint, file, `let x = window; ${writes} x.fetch('/a')`, 'fetch')
    await expectAllowed(eslint, file, `let x = {}; ${writes} x.fetch('/a')`)
  })

  it('does not apply to Vue tests', async () => {
    await expectAllowed(vue(), `${vueRoot}/src/features/io-owner-fixture/session.test.ts`, "fetch('/api/works')")
  })
})
