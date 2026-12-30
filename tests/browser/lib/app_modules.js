'use strict';
/* Lets a Node harness require frontend-app TypeScript modules: their imports
 * leave out the extension, as Vite resolves them, and `t()` reads the classic
 * message runtime that the page loads first. The harness has no page to
 * update, and CI runs it without `node_modules`, so `vue` is a stub. */
const fs = require('fs');
const path = require('path');
const { registerHooks } = require('module');
const { fileURLToPath, pathToFileURL } = require('url');

const APP_SRC = path.resolve(__dirname, '../../../frontend-app/src') + path.sep;

const VUE = 'data:text/javascript,export const reactive = (value) => value';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vue') return { url: VUE, format: 'module', shortCircuit: true };
    if (specifier.startsWith('.') && context.parentURL && context.parentURL.startsWith('file:')) {
      const parent = fileURLToPath(context.parentURL);
      if (parent.startsWith(APP_SRC) && !path.extname(specifier)) {
        const base = path.resolve(path.dirname(parent), specifier);
        for (const candidate of [base + '.ts', path.join(base, 'index.ts')]) {
          if (fs.existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

require('../../../frontend/js/i18n.js');
