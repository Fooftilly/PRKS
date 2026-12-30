/**
 * Copy approved browser dist + licenses into frontend/vendor/.
 * Writes deterministic VERSION files (no fetched dates).
 */
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(root, "..", "..");
const vendorRoot = join(repoRoot, "frontend", "vendor");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function copyOne(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function writeVersion(dir, lines) {
  writeFileSync(join(dir, "VERSION"), lines.filter(Boolean).join("\n") + "\n");
}

function tryCopyLicense(pkgName, destDir) {
  const dir = join(root, "node_modules", ...pkgName.split("/"));
  for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"]) {
    try {
      copyFileSync(join(dir, name), join(destDir, "LICENSE"));
      return;
    } catch {
      /* next */
    }
  }
}

// --- DOMPurify ---
{
  const version = pkg.dependencies.dompurify;
  const dest = join(vendorRoot, "dompurify");
  const srcJs = join(root, "node_modules", "dompurify", "dist", "purify.min.js");
  copyOne(srcJs, join(dest, "purify.min.js"));
  tryCopyLicense("dompurify", dest);
  const hash = sha256(readFileSync(join(dest, "purify.min.js")));
  writeVersion(dest, [
    version,
    "source: https://github.com/cure53/DOMPurify",
    "npm: dompurify@" + version,
    "asset: node_modules/dompurify/dist/purify.min.js",
    "sha256: " + hash,
    "license: MPL-2.0 OR Apache-2.0",
  ]);
  console.log("vendored dompurify", version, hash);
}

// --- EasyMDE ---
{
  const version = pkg.dependencies.easymde;
  const dest = join(vendorRoot, "easymde");
  const js = join(root, "node_modules", "easymde", "dist", "easymde.min.js");
  const css = join(root, "node_modules", "easymde", "dist", "easymde.min.css");
  copyOne(js, join(dest, "easymde.min.js"));
  copyOne(css, join(dest, "easymde.min.css"));
  tryCopyLicense("easymde", dest);
  const jsHash = sha256(readFileSync(join(dest, "easymde.min.js")));
  const cssHash = sha256(readFileSync(join(dest, "easymde.min.css")));
  writeVersion(dest, [
    version,
    "source: https://github.com/Ionaru/easy-markdown-editor",
    "npm: easymde@" + version,
    "asset: node_modules/easymde/dist/easymde.min.js",
    "css: node_modules/easymde/dist/easymde.min.css",
    "sha256-js: " + jsHash,
    "sha256-css: " + cssHash,
    "license: MIT",
  ]);
  console.log("vendored easymde", version);
}

// --- KaTeX ---
{
  const version = pkg.dependencies.katex;
  const dest = join(vendorRoot, "katex");
  const dist = join(root, "node_modules", "katex", "dist");
  const fonts = readdirSync(join(dist, "fonts")).filter((name) => name.endsWith(".woff2")).sort();
  const css = readFileSync(join(dist, "katex.min.css"), "utf8")
    .replace(/,url\([^)]*\.(?:woff|ttf)\) ?format\("[a-z]+"\)/g, "");
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "katex.min.css"), css);
  copyOne(join(dist, "katex.min.js"), join(dest, "katex.min.js"));
  for (const name of fonts) copyOne(join(dist, "fonts", name), join(dest, "fonts", name));
  tryCopyLicense("katex", dest);
  writeVersion(dest, [
    version,
    "source: https://github.com/KaTeX/KaTeX",
    "npm: katex@" + version,
    "asset: node_modules/katex/dist/katex.min.js",
    "css: node_modules/katex/dist/katex.min.css (WOFF2 fonts only)",
    "sha256-js: " + sha256(readFileSync(join(dest, "katex.min.js"))),
    "sha256-css: " + sha256(css),
    "license: MIT",
  ]);
  console.log("vendored katex", version);
}

// --- CodeMirror 5 ---
{
  const version = pkg.dependencies.codemirror;
  const dest = join(vendorRoot, "codemirror");
  const lib = join(root, "node_modules", "codemirror", "lib", "codemirror.js");
  const hintJs = join(root, "node_modules", "codemirror", "addon", "hint", "show-hint.js");
  const hintCss = join(root, "node_modules", "codemirror", "addon", "hint", "show-hint.css");
  copyOne(lib, join(dest, "codemirror.js"));
  copyOne(hintJs, join(dest, "show-hint.js"));
  copyOne(hintCss, join(dest, "show-hint.css"));
  tryCopyLicense("codemirror", dest);
  writeVersion(dest, [
    version,
    "source: https://github.com/codemirror/codemirror5",
    "npm: codemirror@" + version,
    "lib: node_modules/codemirror/lib/codemirror.js",
    "show-hint-js: node_modules/codemirror/addon/hint/show-hint.js",
    "show-hint-css: node_modules/codemirror/addon/hint/show-hint.css",
    "sha256-lib: " + sha256(readFileSync(join(dest, "codemirror.js"))),
    "sha256-show-hint-js: " + sha256(readFileSync(join(dest, "show-hint.js"))),
    "sha256-show-hint-css: " + sha256(readFileSync(join(dest, "show-hint.css"))),
    "license: MIT",
  ]);
  console.log("vendored codemirror", version);
}

// --- Lucide ---
{
  const version = pkg.dependencies.lucide;
  const dest = join(vendorRoot, "lucide");
  const srcJs = join(root, "node_modules", "lucide", "dist", "umd", "lucide.min.js");
  copyOne(srcJs, join(dest, "lucide.min.js"));
  tryCopyLicense("lucide", dest);
  const hash = sha256(readFileSync(join(dest, "lucide.min.js")));
  writeVersion(dest, [
    version,
    "source: https://github.com/lucide-icons/lucide",
    "npm: lucide@" + version,
    "asset: node_modules/lucide/dist/umd/lucide.min.js",
    "sha256: " + hash,
    "license: ISC",
  ]);
  console.log("vendored lucide", version, hash);
}

// --- idb ---
{
  const version = pkg.dependencies.idb;
  const dest = join(vendorRoot, "idb");
  copyOne(join(root, "node_modules", "idb", "build", "umd.js"), join(dest, "idb.min.js"));
  tryCopyLicense("idb", dest);
  const hash = sha256(readFileSync(join(dest, "idb.min.js")));
  writeVersion(dest, [
    version,
    "source: https://github.com/jakearchibald/idb",
    "npm: idb@" + version,
    "asset: node_modules/idb/build/umd.js",
    "sha256: " + hash,
    "license: ISC",
  ]);
  console.log("vendored idb", version, hash);
}

// --- citeproc-js ---
// The npm package ships only a CommonJS build whose last statement is
// `module.exports = CSL`. In a browser that statement throws after the
// top-level `var CSL` has already been declared, so the vendored copy is
// the same file with that one statement removed. Loaded on demand by the
// citation formatter (frontend-app/src/features/citations/engine.ts).
{
  const version = pkg.dependencies.citeproc;
  const dest = join(vendorRoot, "citeproc");
  const src = join(root, "node_modules", "citeproc", "citeproc_commonjs.js");
  const text = readFileSync(src, "utf8");
  const exportLine = /\nmodule\.exports = CSL;?\s*$/;
  if (!exportLine.test(text)) {
    throw new Error("citeproc_commonjs.js no longer ends with `module.exports = CSL`");
  }
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "citeproc.js"), text.replace(exportLine, "\n"));
  tryCopyLicense("citeproc", dest);
  const hash = sha256(readFileSync(join(dest, "citeproc.js")));
  writeVersion(dest, [
    version,
    "source: https://github.com/Juris-M/citeproc-js",
    "npm: citeproc@" + version,
    "asset: node_modules/citeproc/citeproc_commonjs.js (trailing `module.exports = CSL` removed)",
    "sha256: " + hash,
    "license: CPAL-1.0 OR AGPL-3.0-or-later",
  ]);
  console.log("vendored citeproc", version, hash);
}

// --- barcode-detector ---
// Reads an ISBN from the camera where the browser has no BarcodeDetector of
// its own. Loaded on demand by frontend-app/src/features/scan/reader.ts, which
// takes the WebAssembly file from here instead of the package's CDN.
{
  const version = pkg.dependencies["barcode-detector"];
  const engine = pkg.dependencies["zxing-wasm"];
  const needed = JSON.parse(readFileSync(join(root, "node_modules", "barcode-detector", "package.json"), "utf8")).dependencies["zxing-wasm"];
  if (needed !== engine) throw new Error(`barcode-detector ${version} needs zxing-wasm ${needed}, not ${engine}`);
  const dest = join(vendorRoot, "barcode-detector");
  copyOne(join(root, "node_modules", "barcode-detector", "dist", "iife", "ponyfill.js"), join(dest, "barcode-detector.js"));
  copyOne(join(root, "node_modules", "zxing-wasm", "dist", "reader", "zxing_reader.wasm"), join(dest, "zxing_reader.wasm"));
  tryCopyLicense("barcode-detector", dest);
  copyOne(join(root, "node_modules", "zxing-wasm", "LICENSE"), join(dest, "LICENSE-zxing-wasm"));
  copyOne(join(root, "licenses", "zxing-cpp-LICENSE"), join(dest, "LICENSE-zxing-cpp"));
  writeVersion(dest, [
    version,
    "source: https://github.com/Sec-ant/barcode-detector",
    "npm: barcode-detector@" + version + ", zxing-wasm@" + engine,
    "js: node_modules/barcode-detector/dist/iife/ponyfill.js",
    "wasm: node_modules/zxing-wasm/dist/reader/zxing_reader.wasm",
    "sha256-js: " + sha256(readFileSync(join(dest, "barcode-detector.js"))),
    "sha256-wasm: " + sha256(readFileSync(join(dest, "zxing_reader.wasm"))),
    "license: MIT (zxing-cpp inside the wasm: Apache-2.0)",
  ]);
  console.log("vendored barcode-detector", version);
}

// --- mediabunny ---
// Reads the sound shape of a recording. Loaded on demand by
// frontend-app/src/features/sound/shape.ts.
{
  const version = pkg.dependencies.mediabunny;
  const dest = join(vendorRoot, "mediabunny");
  copyOne(join(root, "node_modules", "mediabunny", "dist", "bundles", "mediabunny.min.cjs"), join(dest, "mediabunny.min.js"));
  tryCopyLicense("mediabunny", dest);
  const hash = sha256(readFileSync(join(dest, "mediabunny.min.js")));
  writeVersion(dest, [
    version,
    "source: https://github.com/Vanilagy/mediabunny",
    "npm: mediabunny@" + version,
    "asset: node_modules/mediabunny/dist/bundles/mediabunny.min.cjs",
    "sha256: " + hash,
    "license: MPL-2.0",
  ]);
  console.log("vendored mediabunny", version, hash);
}

// --- OpenSeadragon ---
// Zooms and moves large pictures. Loaded on demand by
// frontend-app/src/features/pictures/viewer.ts.
{
  const version = pkg.dependencies.openseadragon;
  const dest = join(vendorRoot, "openseadragon");
  copyOne(join(root, "node_modules", "openseadragon", "build", "openseadragon", "openseadragon.min.js"), join(dest, "openseadragon.min.js"));
  tryCopyLicense("openseadragon", dest);
  const hash = sha256(readFileSync(join(dest, "openseadragon.min.js")));
  writeVersion(dest, [
    version,
    "source: https://github.com/openseadragon/openseadragon",
    "npm: openseadragon@" + version,
    "asset: node_modules/openseadragon/build/openseadragon/openseadragon.min.js",
    "sha256: " + hash,
    "license: BSD-3-Clause",
  ]);
  console.log("vendored openseadragon", version, hash);
}

// --- Swagger UI ---
// Only the admin API reference page (/api/docs) loads it.
{
  const version = pkg.dependencies["swagger-ui-dist"];
  const dest = join(vendorRoot, "swagger-ui");
  const dist = join(root, "node_modules", "swagger-ui-dist");
  copyOne(join(dist, "swagger-ui-bundle.js"), join(dest, "swagger-ui-bundle.js"));
  copyOne(join(dist, "swagger-ui-bundle.js.LICENSE.txt"), join(dest, "swagger-ui-bundle.js.LICENSE.txt"));
  copyOne(join(dist, "swagger-ui.css"), join(dest, "swagger-ui.css"));
  copyOne(join(dist, "NOTICE"), join(dest, "NOTICE"));
  tryCopyLicense("swagger-ui-dist", dest);
  writeVersion(dest, [
    version,
    "source: https://github.com/swagger-api/swagger-ui",
    "npm: swagger-ui-dist@" + version,
    "js: node_modules/swagger-ui-dist/swagger-ui-bundle.js",
    "css: node_modules/swagger-ui-dist/swagger-ui.css",
    "sha256-js: " + sha256(readFileSync(join(dest, "swagger-ui-bundle.js"))),
    "sha256-css: " + sha256(readFileSync(join(dest, "swagger-ui.css"))),
    "license: Apache-2.0",
  ]);
  console.log("vendored swagger-ui", version);
}

