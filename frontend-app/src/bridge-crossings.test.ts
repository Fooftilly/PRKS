import { ESLint, type Linter } from 'eslint'
import ts from 'typescript'
import tseslint from 'typescript-eslint'
import vueParser from 'vue-eslint-parser'
import { beforeAll, describe, expect, it } from 'vitest'
import envSource from '../env.d.ts?raw'

// Vitest rewrites import.meta.url to /@fs/ URLs; the test process runs in frontend-app.
const vueRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd()
const repoRoot = vueRoot.replace(/\/frontend-app\/?$/, '')

interface CrossingRecord {
  file: string
  line: number
  name: string | null
  access: 'read' | 'write' | 'unresolved' | 'accessor'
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
const crossingModule = `${repoRoot}/scripts/ci/frontend_bridge_crossings.mjs`
const { CLASSIC_DECLARATIONS, VUE_DECLARATIONS, VENDOR_DECLARATIONS, createCrossingCollector, crossingProblems } =
  (await import(/* @vite-ignore */ crossingModule)) as CrossingModule

const buildScripts = import.meta.glob('../scripts/build-*.mjs', { query: '?raw', import: 'default', eager: true })
/** Entries of the generated classic scripts: their code runs as the `frontend/js/` output, which is read instead. */
const classicEntries = new Set(
  Object.values(buildScripts).flatMap((text) => [...String(text).matchAll(/entry: '(src\/[^']+)'/g)].map((m) => `frontend-app/${m[1]}`)),
)

/** 'classic' for classic scripts, 'vue' for frontend-app source; tests, stories and classic entries are not Vue. */
function side(file: string): 'classic' | 'vue' | null {
  if (file.startsWith('frontend/js/')) return 'classic'
  if (!file.startsWith('frontend-app/src/') || classicEntries.has(file)) return null
  if (/\.test\.ts$|\.stories\.ts$|\/test-support\//.test(file)) return null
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
async function windowAccessors(): Promise<Set<string>> {
  const records: CrossingRecord[] = []
  await linter(records, 'module').lintFiles(VUE_SOURCES)
  return new Set(records.filter((record) => record.access === 'accessor').map((record) => `${record.file}#${record.name}`))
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
    const modules = unparsed(first).filter((file) => file.startsWith(`${repoRoot}/frontend/js/`))
    results.push(...first.filter((result) => !modules.includes(result.filePath)))
    // Records of a file that did not parse are empty, so nothing is counted twice.
    if (modules.length) results.push(...(await linter(records, 'module').lintFiles(modules)))
  }
  for (const { file, text } of planted) results.push(...(await linter(records, 'script').lintText(text, { filePath: `${repoRoot}/${file}` })))
  expect(unparsed(results)).toEqual([])
  const prefix = `${repoRoot}/`
  return records.map((record) => ({ ...record, file: record.file.slice(prefix.length) }))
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
        ].join('\n'),
      },
    ])
    const seen = (world: string, access: string) =>
      records.filter((r) => side(r.file) === world && r.access === access).map((r) => r.name).sort()
    expect(seen('classic', 'write')).toEqual(['prksPlantedA', 'prksPlantedB', 'prksPlantedC', 'prksPlantedD'])
    expect(seen('classic', 'read')).toEqual(['prksVuePlantedClose'])
    expect(seen('vue', 'read')).toEqual(['prksPlantedA', 'prksPlantedB', 'prksPlantedC', 'prksPlantedD'])
    expect(seen('vue', 'unresolved')).toEqual([null])
  })
})
