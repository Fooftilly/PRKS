import { frontendIoOwnerConfigs } from './scripts/ci/frontend_io_owners.mjs';
import { noFakeWindowResizePlugin } from './scripts/ci/no_fake_window_resize.mjs';

const bugRules = {
  "constructor-super": "error",
  "for-direction": "error",
  "getter-return": "error",
  "no-async-promise-executor": "error",
  "no-class-assign": "error",
  "no-compare-neg-zero": "error",
  "no-cond-assign": ["error", "except-parens"],
  "no-const-assign": "error",
  "no-constant-binary-expression": "error",
  "no-debugger": "error",
  "no-dupe-args": "error",
  "no-dupe-class-members": "error",
  "no-dupe-else-if": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-empty-character-class": "error",
  "no-ex-assign": "error",
  "no-func-assign": "error",
  "no-import-assign": "error",
  "no-invalid-regexp": "error",
  "no-loss-of-precision": "error",
  "no-misleading-character-class": "error",
  "no-new-native-nonconstructor": "error",
  "no-obj-calls": "error",
  "no-promise-executor-return": "error",
  "no-self-assign": "error",
  "no-self-compare": "error",
  "no-setter-return": "error",
  "no-sparse-arrays": "error",
  "no-this-before-super": "error",
  "no-unexpected-multiline": "error",
  "no-unreachable": "error",
  "no-unreachable-loop": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-unsafe-optional-chaining": "error",
  "no-unused-labels": "error",
  "no-useless-backreference": "error",
  "no-useless-catch": "error",
  "no-with": "error",
  "require-yield": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
  // `== null` is the one loose comparison kept: it matches null and undefined.
  "eqeqeq": ["error", "always", { null: "ignore" }],
  "no-extend-native": "error",
  "no-proto": "error",
  "no-prototype-builtins": "error",
};

export default [
  {
    ignores: [
      // Build outputs (scripts/build_frontend.py). Their sources are linted
      // in frontend-app/ and frontend/sw.source.js.
      "frontend/sw.js",
      "frontend/vendor/**",
      "frontend/vue/**",
      "frontend/js/workspace-model.js",
      "frontend/js/work-route-projection.js",
      "frontend/js/search-query-codec.js",
      "frontend/js/tab-leave.js",
      "frontend/js/owner-resource.js",
      "frontend/js/editor-recovery.js",
      "frontend/js/route-model.js",
      "frontend/js/video-sites.js",
      "frontend/js/sync-reconcile.js",
      "frontend/js/note-save.js",
      "frontend/js/i18n.js",
      "frontend/js/i18n-english.js",
      "tools/**/node_modules/**",
      ".playwright-browsers/**",
    ],
  },
  {
    files: [
      "frontend/**/*.js",
      "tests/browser/**/*.js",
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
    },
    rules: bugRules,
  },
  {
    files: ["frontend/**/*.js"],
    plugins: { prks: noFakeWindowResizePlugin },
    rules: {
      "prks/no-synthetic-window-resize": "error",
    },
  },
  ...frontendIoOwnerConfigs({ root: "", scope: "frontend/", files: ["frontend/**/*.js"] }),
  {
    files: [
      "frontend/js/components/works-pdf.js",
      "frontend/js/pdf-annotation-catch-up.js",
      "frontend/js/pdf-annotation-edits.js",
      "frontend/js/pdf-cache-install.js",
      "frontend/js/pdf-managed-write.js",
      "frontend/js/pdf-viewer-replacement.js",
      "frontend/js/pdf-viewer-runtime.js",
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
  },
  {
    files: [
      "tests/browser/**/*.js",
    ],
    rules: {
      // Test delay helpers commonly use concise Promise executors where the
      // resolver call is returned implicitly; the value itself is ignored.
      "no-promise-executor-return": "off",
    },
  },
];
