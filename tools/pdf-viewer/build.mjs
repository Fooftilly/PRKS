import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { bundleReferencesCdnReact } from './scripts/cdn-react-guard.mjs';
import { runGuards } from './scripts/guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const outDir = join(repoRoot, 'frontend', 'vendor', 'prks-pdf-viewer');
const modules = join(here, 'node_modules', '@embedpdf');
// The viewer passes these paths to localEngine(); explicit sources never fall back to a CDN.
const engineFiles = {
    wasm: [join(modules, 'engine-runtime-wasm32', 'lib', 'embedpdf.wasm'), 'embedpdf.wasm'],
    worker: [join(modules, 'engine', 'workers', 'embedpdf-worker.js'), 'embedpdf-worker.js'],
    encoderWorker: [join(modules, 'engine', 'workers', 'encoder-worker.js'), 'encoder-worker.js'],
};

function sha256(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function copyLicense(pkgName, destName) {
    const dir = join(here, 'node_modules', ...pkgName.split('/'));
    for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'NOTICE.md']) {
        const p = join(dir, name);
        try {
            copyFileSync(p, join(outDir, 'LICENSES', destName + '-' + name));
        } catch {
            /* next */
        }
    }
}

const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
mkdirSync(join(outDir, 'LICENSES'), { recursive: true });

runGuards(here);
execFileSync(join(here, 'node_modules', 'typescript', 'bin', 'tsc'), ['--noEmit'], {
    cwd: here,
    stdio: 'inherit',
});

rmSync(join(outDir, 'chunks'), { recursive: true, force: true });
const result = await esbuild.build({
    absWorkingDir: here,
    entryPoints: { 'prks-pdf-viewer': 'src/index.ts' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    outdir: outDir,
    // The engine imports the inline worker, the fallback fonts and the
    // standard 14 fonts on demand. Split, they load only when a PDF needs them.
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    jsx: 'automatic',
    sourcemap: false,
    metafile: true,
    minify: true,
    logLevel: 'info',
    define: {
        'process.env.NODE_ENV': '"production"',
    },
    loader: { '.css': 'css' },
});

const meta = result.metafile;
const reactInputs = Object.keys(meta.inputs).filter(
    (p) => p.includes('node_modules/react/') || p.includes('node_modules/react-dom/'),
);
const outputImports = Object.values(meta.outputs).flatMap((out) => out.imports || []);
try {
    unlinkSync(join(outDir, 'esbuild-meta.json'));
} catch {
    /* optional leftover */
}

for (const [source, name] of Object.values(engineFiles)) copyFileSync(source, join(outDir, name));

// The runtime package's LICENSE covers its own build, not the PDFium engine
// compiled into embedpdf.wasm. Ship PDFium's upstream notice with every build.
copyFileSync(
    join(here, 'licenses', 'pdfium-runtime-LICENSE'),
    join(outDir, 'LICENSES', 'pdfium-runtime-LICENSE'),
);

copyLicense('@embedpdf/react', 'embedpdf-react');
copyLicense('@embedpdf/core', 'embedpdf-core');
copyLicense('@embedpdf/engine', 'embedpdf-engine');
copyLicense('@embedpdf/engine-runtime-wasm32', 'embedpdf-engine-runtime-wasm32');
copyLicense('react', 'react');
copyLicense('react-dom', 'react-dom');

const jsText = readFileSync(join(outDir, 'prks-pdf-viewer.js'), 'utf8');
const jsBuf = Buffer.from(jsText);
const cssPath = join(outDir, 'prks-pdf-viewer.css');
let cssHash = '';
try {
    cssHash = sha256(readFileSync(cssPath));
} catch {
    writeFileSync(cssPath, '/* bundled beside JS */\n');
}

const embedpdfVersion = pkg.dependencies['@embedpdf/react'];
const thirdParty = [
    '@embedpdf/react ' + embedpdfVersion,
    '@embedpdf/engine ' + pkg.dependencies['@embedpdf/engine'],
    'PDFium WASM engine — see LICENSES/pdfium-runtime-LICENSE (upstream BSD-style and Apache-2.0 terms)',
    'react ' + pkg.dependencies.react,
    'react-dom ' + pkg.dependencies['react-dom'],
].join('\n');
writeFileSync(join(outDir, 'THIRD_PARTY.md'), thirdParty + '\n');

const manifest = {
    embedpdf: embedpdfVersion,
    react: pkg.dependencies.react,
    reactDom: pkg.dependencies['react-dom'],
    fontFallback: null,
    engineFiles: Object.fromEntries(Object.entries(engineFiles).map(([key, [, name]]) => [key, name])),
    esbuild: esbuild.version,
    reactMetafileInputs: reactInputs,
    chunks: Object.fromEntries(
        readdirSync(join(outDir, 'chunks'))
            .sort()
            .map((name) => [name, sha256(readFileSync(join(outDir, 'chunks', name)))]),
    ),
    outputSha256: {
        js: sha256(jsBuf),
        css: cssHash,
        ...Object.fromEntries(
            Object.entries(engineFiles).map(([key, [, name]]) => [key, sha256(readFileSync(join(outDir, name)))]),
        ),
    },
};
writeFileSync(join(outDir, 'BUILD-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(
    join(outDir, 'VERSION'),
    `embedpdf ${embedpdfVersion}\nreact ${pkg.dependencies.react}\nreact-dom ${pkg.dependencies['react-dom']}\nfontFallback null\n`,
);

if (bundleReferencesCdnReact(jsText)) {
    throw new Error('bundle references CDN React');
}
if (
    outputImports.some(
        (imp) => imp.external && (imp.path === 'react' || imp.path === 'react-dom'),
    )
) {
    throw new Error('esbuild left react as external');
}
if (!reactInputs.length) {
    throw new Error('esbuild metafile has no React inputs (React was not bundled)');
}

console.log('wrote', outDir);

