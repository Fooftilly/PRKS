/**
 * Production Vite build for the PRKS Vue bootstrap.
 * Writes frontend/vue/ and the classic scripts in frontend/js/; all are
 * build outputs that Git ignores. scripts/build_frontend.py runs this.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderLicenseInventory } from "./vue-license-inventory.mjs";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(appRoot, "..");
const outDir = join(repoRoot, "frontend", "vue");
const allowedNames = new Set(["prks-vue.js", "BUILD-MANIFEST.json", "THIRD_PARTY_LICENSES.md"]);

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// The notice gets its lockfile table before Vite runs, so an unknown license
// fails the build first. The hand-reviewed source file stays unchanged.
const pkg = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8"));
const lockfile = JSON.parse(readFileSync(join(appRoot, "package-lock.json"), "utf8"));
const licenseNotices = renderLicenseInventory(
  readFileSync(join(appRoot, "THIRD_PARTY_LICENSES.md"), "utf8"),
  pkg,
  lockfile,
);

const viteBin = join(appRoot, "node_modules", "vite", "bin", "vite.js");
const built = spawnSync(process.execPath, [viteBin, "build"], {
  cwd: appRoot,
  stdio: "inherit",
});
if (built.status !== 0) {
  process.exit(built.status || 1);
}

const emittedIndex = join(outDir, "index.html");
if (existsSync(emittedIndex)) {
  rmSync(emittedIndex);
}

const emittedCss = readdirSync(outDir).filter((name) => name.endsWith(".css"));
if (emittedCss.length) {
  console.error(
    "Vite left a stylesheet in frontend/vue; CSS must be inlined into prks-vue.js:",
    emittedCss.join(", "),
  );
  process.exit(1);
}

writeFileSync(join(outDir, "THIRD_PARTY_LICENSES.md"), licenseNotices);
const unexpected = readdirSync(outDir).filter((name) => !allowedNames.has(name));
if (unexpected.length) {
  console.error("unexpected Vite output in frontend/vue:", unexpected.join(", "));
  process.exit(1);
}

const jsPath = join(outDir, "prks-vue.js");
if (!existsSync(jsPath)) {
  console.error("Vite did not emit frontend/vue/prks-vue.js");
  process.exit(1);
}

const outputSha256 = {
  "prks-vue.js": sha256(jsPath),
};

const manifest = {
  schema_version: 1,
  vue: pkg.dependencies.vue,
  tanstackVueQuery: pkg.dependencies["@tanstack/vue-query"],
  vueUse: pkg.dependencies["@vueuse/core"],
  vite: pkg.devDependencies.vite,
  typescript: pkg.devDependencies.typescript,
  vueTsc: pkg.devDependencies["vue-tsc"],
  vitest: pkg.devDependencies.vitest,
  outputSha256,
};
writeFileSync(join(outDir, "BUILD-MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");

const modelBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-workspace-model.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (modelBuild.status !== 0) {
  process.exit(modelBuild.status || 1);
}

const workRouteBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-work-route.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (workRouteBuild.status !== 0) {
  process.exit(workRouteBuild.status || 1);
}

const searchCodecBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-search-codec.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (searchCodecBuild.status !== 0) {
  process.exit(searchCodecBuild.status || 1);
}

const tabLeaveBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-tab-leave.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (tabLeaveBuild.status !== 0) {
  process.exit(tabLeaveBuild.status || 1);
}

const ownerResourceBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-owner-resource.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (ownerResourceBuild.status !== 0) {
  process.exit(ownerResourceBuild.status || 1);
}

const editorRecoveryBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-editor-recovery.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (editorRecoveryBuild.status !== 0) {
  process.exit(editorRecoveryBuild.status || 1);
}

const routeModelBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-route-model.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (routeModelBuild.status !== 0) {
  process.exit(routeModelBuild.status || 1);
}

const videoSitesBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-video-sites.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (videoSitesBuild.status !== 0) {
  process.exit(videoSitesBuild.status || 1);
}

const syncReconcileBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-sync-reconcile.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (syncReconcileBuild.status !== 0) {
  process.exit(syncReconcileBuild.status || 1);
}

const noteSaveBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-note-save.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (noteSaveBuild.status !== 0) {
  process.exit(noteSaveBuild.status || 1);
}

const i18nBuild = spawnSync(process.execPath, [join(appRoot, "scripts/build-i18n.mjs")], {
  cwd: appRoot,
  stdio: "inherit",
});
if (i18nBuild.status !== 0) {
  process.exit(i18nBuild.status || 1);
}
