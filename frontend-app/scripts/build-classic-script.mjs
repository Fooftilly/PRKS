/**
 * Emit one classic IIFE from a TypeScript entry into frontend/js.
 * Does not write frontend/vue or touch the Vue application bundle.
 *
 * With PRKS_CLASSIC_SOURCE_MAP_DIR set, the script and a hidden source map
 * go to that directory instead, and frontend/js is not written: the E2E
 * coverage map reads the map to name the TypeScript lines a test ran.
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(appRoot, '..')

export async function buildClassicScript({ entry, name, fileName, stagingName, banner }) {
  const mapDir = process.env.PRKS_CLASSIC_SOURCE_MAP_DIR || ''
  const staging = join(appRoot, stagingName)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })

  const built = await build({
    configFile: false,
    root: appRoot,
    publicDir: false,
    logLevel: 'warn',
    build: {
      lib: {
        entry: join(appRoot, entry),
        name,
        formats: ['iife'],
        fileName: () => fileName,
      },
      outDir: staging,
      emptyOutDir: true,
      sourcemap: mapDir ? 'hidden' : false,
      minify: false,
      cssCodeSplit: false,
      rollupOptions: {
        output: {
          extend: false,
          inlineDynamicImports: true,
          ...(banner ? { banner } : {}),
          footer:
            'if (typeof module === "object" && module != null && module.exports) {\n' +
            `  module.exports = ${name};\n` +
            '}\n',
        },
      },
    },
  })

  if (Array.isArray(built) ? built.some((item) => item == null) : !built) {
    console.error(fileName, 'build produced no result')
    process.exit(1)
  }

  const emitted = readdirSync(staging).filter((item) => item !== fileName && !(mapDir && item === `${fileName}.map`))
  if (emitted.length) {
    console.error('unexpected', fileName, 'output:', emitted.join(', '))
    process.exit(1)
  }

  if (mapDir) {
    mkdirSync(mapDir, { recursive: true })
    cpSync(join(staging, fileName), join(mapDir, fileName))
    // The map moves out of the staging directory, so its sources become absolute.
    const map = JSON.parse(readFileSync(join(staging, `${fileName}.map`), 'utf8'))
    map.sources = map.sources.map((source) => resolve(staging, source))
    writeFileSync(join(mapDir, `${fileName}.map`), JSON.stringify(map))
  } else {
    cpSync(join(staging, fileName), join(repoRoot, 'frontend/js', fileName))
  }
  rmSync(staging, { recursive: true, force: true })
}
