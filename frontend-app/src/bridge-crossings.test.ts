import { ESLint, type Linter } from 'eslint'
import ts from 'typescript'
import tseslint from 'typescript-eslint'
import vueParser from 'vue-eslint-parser'
import { beforeAll, describe, expect, it } from 'vitest'
import envSource from '../env.d.ts?raw'

/** A native path with `/` separators; ESLint and Node accept both forms on Windows. */
function slashPath(path: string): string {
  return path.replace(/\\/g, '/')
}

/** The repository root of the `frontend-app` working directory, with `/` separators. */
function repositoryRoot(cwd: string): string {
  return slashPath(cwd).replace(/\/frontend-app\/?$/, '')
}

/** The repository-relative, `/`-separated name of an absolute path, or null outside `root`. */
function repositoryName(path: string, root: string): string | null {
  const prefix = `${slashPath(root).replace(/\/$/, '')}/`
  const name = slashPath(path)
  // Windows drive letters and folder names do not depend on case.
  const inside = /^[A-Za-z]:\//.test(prefix) ? name.toLowerCase().startsWith(prefix.toLowerCase()) : name.startsWith(prefix)
  return inside ? name.slice(prefix.length) : null
}

// Vitest rewrites import.meta.url to /@fs/ URLs; the test process runs in frontend-app.
const vueRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd()
const repoRoot = repositoryRoot(vueRoot)

interface CrossingRecord {
  file: string
  line: number
  name: string | null
  access: 'read' | 'write' | 'delete' | 'unresolved' | 'accessor'
}

interface CrossingModule {
  CLASSIC_DECLARATIONS: string
  VUE_DECLARATIONS: string
  VENDOR_DECLARATIONS: string
  createCrossingCollector(records: CrossingRecord[], options?: { accessors?: Set<string> }): NonNullable<Linter.Config['plugins']>[string]
  crossingProblems(input: {
    records: CrossingRecord[]
    classic: Map<string, number>
    vue: Map<string, number>
    vendor: Map<string, number>
    standard: Set<string>
    side: (file: string) => string | null
  }): string[]
}
// A plain ES module with no TypeScript declarations, shared with the lint configurations.
// No Node typings in this package, so `node:url` is loaded by name.
const nodeUrl = 'node:url'
const { pathToFileURL } = (await import(/* @vite-ignore */ nodeUrl)) as { pathToFileURL(path: string): URL }
const nodeFs = 'node:fs'
const { readFileSync } = (await import(/* @vite-ignore */ nodeFs)) as { readFileSync(path: string, encoding: 'utf8'): string }
const crossingModule = pathToFileURL(`${repoRoot}/scripts/ci/frontend_bridge_crossings.mjs`).href
const { CLASSIC_DECLARATIONS, VUE_DECLARATIONS, VENDOR_DECLARATIONS, createCrossingCollector, crossingProblems } =
  (await import(/* @vite-ignore */ crossingModule)) as CrossingModule

const buildScripts = import.meta.glob('../scripts/build-*.mjs', { query: '?raw', import: 'default', eager: true })
/** Entries of the generated classic scripts: their code runs as the `frontend/js/` output, which is read instead. */
const classicEntries = new Set(
  Object.values(buildScripts).flatMap((text) => [...String(text).matchAll(/entry: '(src\/[^']+)'/g)].map((m) => `frontend-app/${m[1]}`)),
)

/** Not part of the page, so the check does not read them. */
const NOT_SHIPPED = ['frontend-app/**/*.test.ts', 'frontend-app/**/*.stories.ts', 'frontend-app/**/test-support/**']

/** 'classic' for classic scripts, 'vue' for frontend-app source; classic entries are not Vue. */
function side(file: string): 'classic' | 'vue' | null {
  if (file.startsWith('frontend/js/')) return 'classic'
  if (!file.startsWith('frontend-app/src/') || classicEntries.has(file)) return null
  return 'vue'
}

/** The names the browser itself defines on `window`, from the same libraries as tsconfig.json. */
function standardWindowNames(): Set<string> {
  const fileName = '/prks-standard-window.ts'
  const text = 'declare const w: Window & typeof globalThis; export {}'
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: [],
    noEmit: true,
  }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile
  host.getSourceFile = (name, language, ...rest) =>
    name === fileName ? ts.createSourceFile(name, text, language) : getSourceFile.call(host, name, language, ...rest)
  const program = ts.createProgram([fileName], options, host)
  const checker = program.getTypeChecker()
  const statement = program.getSourceFile(fileName)!.statements[0] as ts.VariableStatement
  const type = checker.getTypeAtLocation(statement.declarationList.declarations[0]!.name)
  // Classic scripts also run under Node in their selftests.
  return new Set([...checker.getPropertiesOfType(type).map((symbol) => symbol.name), 'module', 'require', 'exports', 'process'])
}

function collectorConfig(records: CrossingRecord[], classicSource: 'script' | 'module', accessors: Set<string>): Linter.Config[] {
  return [
    { ignores: NOT_SHIPPED },
    { files: ['frontend/js/**/*.js'], languageOptions: { sourceType: classicSource, ecmaVersion: 'latest' } },
    { files: ['frontend-app/**/*.ts'], languageOptions: { parser: tseslint.parser, sourceType: 'module' } },
    {
      files: ['frontend-app/**/*.vue'],
      languageOptions: { parser: vueParser, parserOptions: { parser: tseslint.parser, sourceType: 'module' } },
    },
    { plugins: { crossings: createCrossingCollector(records, { accessors }) }, rules: { 'crossings/collect': 'error' } },
  ]
}

let accessors = new Set<string>()

function linter(records: CrossingRecord[], classicSource: 'script' | 'module'): ESLint {
  return new ESLint({ cwd: repoRoot, overrideConfigFile: true, overrideConfig: collectorConfig(records, classicSource, accessors) })
}

const VUE_SOURCES = ['frontend-app/src/**/*.ts', 'frontend-app/src/**/*.vue']

/** Exported functions that return the window (`runtime()` helpers), so that callers in other files are followed. */
async function windowAccessors(planted: Array<{ file: string; text: string }> = []): Promise<Set<string>> {
  // An accessor may return another file's accessor, which it must name. So a
  // next run reads only the sources that name a new accessor, until none is new.
  accessors = new Set()
  let sources = VUE_SOURCES
  let texts: Map<string, string> | null = null
  for (;;) {
    const records: CrossingRecord[] = []
    const eslint = linter(records, 'module')
    if (planted.length === 0) {
      const results = await eslint.lintFiles(sources)
      texts ??= new Map(results.map(({ filePath }) => [filePath, readFileSync(filePath, 'utf8')]))
    }
    for (const { file, text } of planted) await eslint.lintText(text, { filePath: `${repoRoot}/${file}` })
    const found = records.filter((record) => record.access === 'accessor' && !accessors.has(`${record.file}#${record.name}`))
    if (found.length === 0) return accessors
    accessors = new Set([...accessors, ...found.map((record) => `${record.file}#${record.name}`)])
    if (texts) sources = [...texts].filter(([, text]) => found.some(({ name }) => text.includes(name!))).map(([file]) => file)
  }
}

const unparsed = (results: ESLint.LintResult[]) =>
  results.filter((result) => result.messages.some((message) => message.fatal)).map((result) => result.filePath)

/**
 * Records of every classic script and Vue source file, or of the planted
 * sources only. A classic file that is not a script (`<script type="module">`
 * and its imports) is read again as a module; a file that parses as neither
 * fails the test, so no file drops out of the check unseen.
 */
async function collect(planted: Array<{ file: string; text: string }> = []): Promise<CrossingRecord[]> {
  const records: CrossingRecord[] = []
  const results: ESLint.LintResult[] = []
  if (planted.length === 0) {
    const first = await linter(records, 'script').lintFiles(['frontend/js/**/*.js', ...VUE_SOURCES])
    const modules = unparsed(first).filter((file) => repositoryName(file, repoRoot)?.startsWith('frontend/js/'))
    results.push(...first.filter((result) => !modules.includes(result.filePath)))
    // Records of a file that did not parse are empty, so nothing is counted twice.
    if (modules.length) results.push(...(await linter(records, 'module').lintFiles(modules)))
  }
  for (const { file, text } of planted) results.push(...(await linter(records, 'script').lintText(text, { filePath: `${repoRoot}/${file}` })))
  expect(unparsed(results)).toEqual([])
  return records.map((record) => ({ ...record, file: repositoryName(record.file, repoRoot) ?? slashPath(record.file) }))
}

const envFile = ts.createSourceFile('env.d.ts', envSource, ts.ScriptTarget.ES2022, true)

/** The members of one interface in env.d.ts, with their lines. */
function declaredNames(interfaceName: string): Map<string, number> {
  const names = new Map<string, number>()
  for (const statement of envFile.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== interfaceName) continue
    for (const member of statement.members) {
      if (member.name && ts.isIdentifier(member.name)) {
        names.set(member.name.text, envFile.getLineAndCharacterOfPosition(member.getStart(envFile)).line + 1)
      }
    }
  }
  return names
}

const classic = declaredNames(CLASSIC_DECLARATIONS)
const vue = declaredNames(VUE_DECLARATIONS)
const vendor = declaredNames(VENDOR_DECLARATIONS)
const standard = standardWindowNames()
let tree: CrossingRecord[] = []

function problems(records: CrossingRecord[], declarations = { classic, vue, vendor }): string[] {
  return crossingProblems({ records, ...declarations, standard, side })
}

describe('crossing file names', () => {
  it('resolves the repository root and file names from Windows paths', () => {
    const root = repositoryRoot('C:\\repo\\PRKS\\frontend-app')
    expect(root).toBe('C:/repo/PRKS')
    expect(repositoryName('C:\\repo\\PRKS\\frontend\\js\\app.js', root)).toBe('frontend/js/app.js')
    expect(repositoryName('c:\\repo\\prks\\frontend-app\\src\\main.ts', root)).toBe('frontend-app/src/main.ts')
    expect(side(repositoryName('C:\\repo\\PRKS\\frontend-app\\src\\api\\http.ts', root)!)).toBe('vue')
    expect(repositoryName('C:\\other\\frontend\\js\\app.js', root)).toBeNull()
  })

  it('resolves the same names from POSIX paths', () => {
    const root = repositoryRoot('/home/u/PRKS/frontend-app/')
    expect(root).toBe('/home/u/PRKS')
    expect(repositoryName('/home/u/PRKS/frontend/js/app.js', root)).toBe('frontend/js/app.js')
    expect(repositoryName('/home/u/PRKSX/frontend/js/app.js', root)).toBeNull()
  })
})

describe('classic/Vue window crossings', () => {
  beforeAll(async () => {
    accessors = await windowAccessors()
    tree = await collect()
  }, 180_000)

  it('declares every crossing in env.d.ts, each with a reader and a publisher', () => {
    expect(classicEntries.size).toBeGreaterThan(0)
    expect(accessors.size).toBeGreaterThan(0)
    expect(classic.size).toBeGreaterThan(0)
    expect(vue.size).toBeGreaterThan(0)
    expect(problems(tree)).toEqual([])
  })

  it('fails a Vue read of an undeclared window name', async () => {
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/reader.ts',
      text: [
        'export function plantedRead(): unknown {',
        '  const root = window as Window & { prksPlantedUndeclared?: () => unknown }',
        '  return root.prksPlantedUndeclared?.()',
        '}',
      ].join('\n'),
    }])
    expect(problems([...tree, ...planted])).toEqual([
      'frontend-app/src/features/planted/reader.ts:3 Vue reads window.prksPlantedUndeclared, which env.d.ts does not declare',
    ])
  })

  it('fails a Vue publication that the classic-side declaration does not name', async () => {
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/session.ts',
      text: [
        'export function registerPlantedBridge(root: Window & typeof globalThis): void {',
        '  const target = root as Window & { prksVuePlantedPresent?: () => void }',
        '  target.prksVuePlantedPresent = () => undefined',
        '}',
      ].join('\n'),
    }])
    expect(problems([...tree, ...planted])).toEqual([
      'frontend-app/src/features/planted/session.ts:3 Vue publishes window.prksVuePlantedPresent, which PrksVueGlobals does not declare',
    ])
  })

  it('fails a declaration whose crossing is gone', () => {
    const classicName = 'prksNavigate'
    const vueName = 'prksVuePresentRoute'
    expect(classic.has(classicName) && vue.has(vueName)).toBe(true)
    const without = tree.filter((record) =>
      record.access !== 'read' ||
      !((side(record.file) === 'vue' && record.name === classicName) || record.name === vueName))
    expect(problems(without)).toEqual([
      `${CLASSIC_DECLARATIONS}.${classicName} has no Vue reader`,
      `${VUE_DECLARATIONS}.${vueName} has no reader`,
    ])
  })

  /** One SFC whose `<script setup>` holds a typed window alias and whose template uses it. */
  const sfc = (template: string) => [
    '<script setup lang="ts">',
    'const browser = window as Window & { prksPlantedTemplate?: () => void; prksNavigate?: (hash: string) => void }',
    '</script>',
    '<template>',
    `  ${template}`,
    '</template>',
  ].join('\n')

  it('fails an undeclared window read in a Vue template', async () => {
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/TemplateRead.vue',
      text: sfc('<button @click="browser.prksPlantedTemplate?.()">Go</button>'),
    }])
    expect(problems([...tree, ...planted])).toEqual([
      'frontend-app/src/features/planted/TemplateRead.vue:5 Vue reads window.prksPlantedTemplate, which env.d.ts does not declare',
    ])
  })

  it('fails an undeclared window write in a Vue template', async () => {
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/TemplateWrite.vue',
      text: sfc('<button @click="browser.prksPlantedTemplate = undefined">Go</button>'),
    }])
    expect(problems([...tree, ...planted])).toEqual([
      'frontend-app/src/features/planted/TemplateWrite.vue:5 Vue publishes window.prksPlantedTemplate, which PrksVueGlobals does not declare',
    ])
  })

  it('counts a Vue template as the reader of a declared global', async () => {
    const withoutReaders = tree.filter((record) => !(side(record.file) === 'vue' && record.name === 'prksNavigate'))
    expect(problems(withoutReaders)).toEqual([`${CLASSIC_DECLARATIONS}.prksNavigate has no Vue reader`])
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/TemplateReader.vue',
      text: sfc(`<a v-for="hash in ['#/a']" :key="hash" @click="browser.prksNavigate?.(hash)">Go</a>`),
    }])
    expect(problems([...withoutReaders, ...planted])).toEqual([])
  })

  it('reports a Vue template expression the collector cannot analyze', async () => {
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/TemplateUnread.vue',
      text: sfc(`<button @click="browser.prksNavigate?.('&lsquo;')">Go</button>`),
    }])
    expect(problems([...tree, ...planted])).toEqual([
      'frontend-app/src/features/planted/TemplateUnread.vue:5 Vue window key that the check cannot resolve',
    ])
  })

  it('never counts a deletion as a publication', async () => {
    const withoutPublisher = tree.filter((record) =>
      !(side(record.file) === 'vue' && record.name === 'prksVuePresentRoute' && record.access === 'write'))
    const planted = await collect([{
      file: 'frontend-app/src/features/planted/cleanup.ts',
      text: [
        'export function disposePlanted(target: Window): void {',
        '  delete target.prksVuePresentRoute',
        '  delete (target as Window & { prksPlantedGone?: unknown }).prksPlantedGone',
        '}',
      ].join('\n'),
    }])
    expect(problems([...withoutPublisher, ...planted])).toEqual([
      `${VUE_DECLARATIONS}.prksVuePresentRoute has no Vue publisher`,
      'frontend-app/src/features/planted/cleanup.ts:3 Vue deletes window.prksPlantedGone, which env.d.ts does not declare',
    ].sort((a, b) => a.localeCompare(b)))
  })

  it('follows window accessors that return another file\'s accessor', async () => {
    const dir = 'frontend-app/src/features/planted'
    const files = [
      { file: `${dir}/first.ts`, text: 'export function first(): Window { return window }' },
      { file: `${dir}/second.ts`, text: "import { first } from './first'\nexport function second(): Window { return first() }" },
      { file: `${dir}/third.ts`, text: "import { second } from './second'\nexport function third(): Window { return second() }" },
    ]
    const treeAccessors = accessors
    try {
      const found = await windowAccessors(files)
      expect([...found].map((key) => key.slice(key.lastIndexOf('#') + 1)).sort()).toEqual(['first', 'second', 'third'])
      const records = await collect([{ file: `${dir}/reader.ts`, text: "import { third } from './third'\nvoid third().prksPlantedChain" }])
      expect(records.filter((r) => r.access === 'read').map((r) => r.name)).toEqual(['prksPlantedChain'])
    } finally {
      accessors = treeAccessors
    }
  })

  it('follows the aliases and computed keys that publish and read crossings', async () => {
    const records = await collect([
      {
        file: 'frontend/js/planted-classic.js',
        text: [
          '(function (root) {',
          "    const api = { prksPlantedA: 1, prksPlantedB: 2 };",
          '    Object.keys(api).forEach(function (k) { root[k] = api[k]; });',
          "    Object.assign(root, { prksPlantedC: 3 });",
          "    const closers = { a: 'prksVuePlantedClose' };",
          '    function close(id) { const name = closers[id]; return name && root[name]; }',
          "    close('a');",
          "})(typeof window !== 'undefined' ? window : globalThis);",
          'function prksPlantedD() {}',
        ].join('\n'),
      },
      {
        file: 'frontend-app/src/features/planted/lookups.ts',
        text: [
          "function classic(name: string): unknown { return (globalThis as Record<string, unknown>)[name] }",
          "classic('prksPlantedA')",
          "const { prksPlantedB } = window as unknown as Record<string, unknown>",
          'export function hook(name: \'prksPlantedC\' | \'prksPlantedD\'): unknown { return (window as never)[name] }',
          'export function dynamic(name: string): unknown { return (window as never)[name] }',
          'void prksPlantedB',
          'let prksPlantedG: unknown',
          '({ prksPlantedG } = window as unknown as Record<string, unknown>)',
          ';(window as unknown as Record<string, number>).prksPlantedE += 1',
          ';(window as unknown as Record<string, number>).prksPlantedF++',
        ].join('\n'),
      },
    ])
    const seen = (world: string, access: string) =>
      records.filter((r) => side(r.file) === world && r.access === access).map((r) => r.name).sort()
    expect(seen('classic', 'write')).toEqual(['prksPlantedA', 'prksPlantedB', 'prksPlantedC', 'prksPlantedD'])
    expect(seen('classic', 'read')).toEqual(['prksVuePlantedClose'])
    expect(seen('vue', 'read')).toEqual(['prksPlantedA', 'prksPlantedB', 'prksPlantedC', 'prksPlantedD', 'prksPlantedE', 'prksPlantedF', 'prksPlantedG'])
    expect(seen('vue', 'write')).toEqual(['prksPlantedE', 'prksPlantedF'])
    expect(seen('vue', 'unresolved')).toEqual([null])
  })
})
