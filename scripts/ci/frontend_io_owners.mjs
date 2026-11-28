// Shared by legacy JavaScript and Vue/TypeScript ESLint configurations (#1467).
// Each browser network, IndexedDB and Web Locks entry point has one owner.
// A file that is not listed here MUST reach these APIs through an owner.

export const IO_APIS = ['fetch', 'XMLHttpRequest', 'indexedDB', 'navigator.locks'];

/** Repository-relative owner files and the APIs each one may use directly. */
export const IO_OWNERS = [
  // Network owners.
  { file: 'frontend/js/api.js', allow: ['fetch'] }, // client-error keepalive, backup streams
  { file: 'frontend/js/request-coordinator.js', allow: ['fetch'] },
  { file: 'frontend-app/src/api/http.ts', allow: ['fetch', 'XMLHttpRequest'] }, // XHR upload progress
  { file: 'frontend-app/src/features/setup/setup-service.ts', allow: ['fetch'] }, // setup server, before the app runs
  // Service worker.
  { file: 'frontend/sw.js', allow: ['fetch', 'indexedDB'] },
  // IndexedDB store modules.
  { file: 'frontend/js/local-store.js', allow: ['indexedDB'] },
  { file: 'frontend/js/offline-store.js', allow: ['indexedDB'] },
  { file: 'frontend/js/browser-scope.js', allow: ['indexedDB'] },
  { file: 'frontend-app/src/lifecycle/editor-recovery/store.ts', allow: ['indexedDB'] },
  // Web Locks owners.
  { file: 'frontend/js/sync-runtime.js', allow: ['navigator.locks'] }, // one sync runner per browser
  { file: 'frontend-app/src/lifecycle/editor-recovery/identity.ts', allow: ['navigator.locks'] }, // draft owner lock
  // Generated output of src/lifecycle/editor-recovery/ (store.ts, identity.ts), not a separate owner.
  { file: 'frontend/js/editor-recovery.js', allow: ['indexedDB', 'navigator.locks'] },
  // Approved bypasses.
  { file: 'frontend-app/src/features/citations/engine.ts', allow: ['fetch'] }, // CSL asset load
  { file: 'frontend-app/src/features/create-forms/new-file/NewFileSource.vue', allow: ['fetch'] }, // oEmbed
  // Temporary: the recovery database probe moves behind the editor-recovery storage interface (#1539).
  { file: 'frontend/js/work-lifecycle-state.js', allow: ['indexedDB'] },
];

const GLOBAL_NAMES = new Set(['window', 'globalThis', 'self']);
const GLOBAL_KEYS = new Set(['fetch', 'XMLHttpRequest', 'indexedDB']);

function memberKey(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
  return null;
}

function unwrap(node) {
  while (node && ['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression',
    'TSTypeAssertion', 'ChainExpression'].includes(node.type)) {
    node = node.expression;
  }
  return node;
}

function findVariable(name, scope) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) return variable;
  }
  return null;
}

// Follows the aliases the frontend uses for the global object and for
// navigator: `const nav = navigator`, `x ? self : globalThis`, and the
// `(function (root) { ... })(window)` module wrapper.
function aliases(node, sourceCode, isBase, depth = 0) {
  node = unwrap(node);
  if (!node || depth > 6) return false;
  const follow = (child) => aliases(child, sourceCode, isBase, depth + 1);
  switch (node.type) {
    case 'ConditionalExpression':
      return follow(node.consequent) || follow(node.alternate);
    case 'LogicalExpression':
      return follow(node.left) || follow(node.right);
    case 'MemberExpression':
      return isBase(node, sourceCode, depth);
    case 'Identifier': {
      const variable = findVariable(node.name, sourceCode.getScope(node));
      if (!variable || variable.defs.length === 0) return isBase(node, sourceCode, depth);
      // Any later `x = base` makes `x` an alias: over-reporting is safe, a bypass is not.
      const assigned = variable.references.some((ref) => {
        const parent = ref.identifier.parent;
        return ref.isWrite() && parent.type === 'AssignmentExpression' && parent.left === ref.identifier &&
          follow(parent.right);
      });
      if (assigned) return true;
      const def = variable.defs[0];
      if (def.type === 'Variable' && def.node.id === def.name && def.node.init) return follow(def.node.init);
      if (def.type === 'Variable' && def.node.init) {
        return destructuredBase(def.node.id, def.name, def.node.init, sourceCode, depth + 1) === baseKind(isBase);
      }
      if (def.type === 'Parameter') {
        const fn = def.node;
        const call = fn.parent;
        const index = fn.params.indexOf(def.name);
        if (index >= 0 && call && call.type === 'CallExpression' && unwrap(call.callee) === fn) {
          return follow(call.arguments[index]);
        }
      }
      return false;
    }
    default:
      return false;
  }
}

function isGlobalBase(node, sourceCode, depth = 0) {
  if (node.type === 'Identifier') return GLOBAL_NAMES.has(node.name);
  return GLOBAL_NAMES.has(memberKey(node)) && aliases(node.object, sourceCode, isGlobalBase, depth + 1);
}

function isNavigatorBase(node, sourceCode, depth = 0) {
  if (node.type === 'Identifier') return node.name === 'navigator';
  return memberKey(node) === 'navigator' && aliases(node.object, sourceCode, isGlobalBase, depth + 1);
}

// `typeof fetch` in a TypeScript type names the type only; it reads nothing at run time.
function inTypeQuery(node) {
  let current = node.parent;
  while (current && current.type === 'TSQualifiedName') current = current.parent;
  return Boolean(current && current.type === 'TSTypeQuery');
}

function baseKind(isBase) {
  return isBase === isGlobalBase ? 'global' : 'navigator';
}

/** The property keys from `pattern` down to the binding `target`, or null. */
function patternPath(pattern, target) {
  if (pattern === target) return [];
  if (pattern.type === 'AssignmentPattern') return patternPath(pattern.left, target);
  if (pattern.type !== 'ObjectPattern') return null;
  for (const property of pattern.properties) {
    const key = patternKey(property);
    const rest = key === null ? null : patternPath(property.value, target);
    if (rest) return [key, ...rest];
  }
  return null;
}

// `const { navigator: nav } = window` binds a base only when every key on the
// path stays on a global object or its navigator.
function destructuredBase(pattern, target, init, sourceCode, depth) {
  const path = patternPath(pattern, target);
  if (!path) return null;
  let kind = aliases(init, sourceCode, isGlobalBase, depth) ? 'global'
    : aliases(init, sourceCode, isNavigatorBase, depth) ? 'navigator' : null;
  for (const key of path) {
    if (kind === 'global' && GLOBAL_NAMES.has(key)) continue;
    kind = kind === 'global' && key === 'navigator' ? 'navigator' : null;
    if (!kind) return null;
  }
  return kind;
}

function patternKey(property) {
  if (property.type !== 'Property') return null;
  if (!property.computed && property.key.type === 'Identifier') return property.key.name;
  if (property.key.type === 'Literal') return property.key.value;
  return null;
}

// Reports `const { fetch } = globalThis`, `const { navigator: { locks } } = window`
// and the same shapes in an assignment.
function checkPattern(pattern, base, report) {
  pattern = pattern && pattern.type === 'AssignmentPattern' ? pattern.left : pattern;
  if (!pattern || pattern.type !== 'ObjectPattern') return;
  for (const property of pattern.properties) {
    const key = patternKey(property);
    if (base === 'global' && GLOBAL_KEYS.has(key)) report(property, key);
    else if (base === 'global' && GLOBAL_NAMES.has(key)) checkPattern(property.value, 'global', report);
    else if (base === 'global' && key === 'navigator') checkPattern(property.value, 'navigator', report);
    else if (base === 'navigator' && key === 'locks') report(property, 'navigator.locks');
  }
}

export const frontendIoOwnerPlugin = {
  rules: {
    'single-io-owner': {
      meta: {
        type: 'problem',
        schema: [{
          type: 'object',
          properties: { allow: { type: 'array', items: { enum: IO_APIS } } },
          additionalProperties: false,
        }],
        messages: {
          owner: '{{api}} has one owner. Call the owner module (src/api/ in Vue, prksRequest or the store ' +
            'modules in classic JavaScript), or list an approved bypass in scripts/ci/frontend_io_owners.mjs.',
        },
      },
      create(context) {
        const allow = new Set(context.options[0]?.allow ?? []);
        const sourceCode = context.sourceCode;
        const report = (node, api) => {
          if (!allow.has(api)) context.report({ node, messageId: 'owner', data: { api } });
        };
        return {
          MemberExpression(node) {
            const key = memberKey(node);
            if (GLOBAL_KEYS.has(key) && aliases(node.object, sourceCode, isGlobalBase)) {
              report(node, key);
            } else if (key === 'locks' && aliases(node.object, sourceCode, isNavigatorBase)) {
              report(node, 'navigator.locks');
            }
          },
          'VariableDeclarator, AssignmentExpression'(node) {
            const pattern = node.type === 'VariableDeclarator' ? node.id : node.left;
            const value = node.type === 'VariableDeclarator' ? node.init : node.right;
            if (!value || pattern.type !== 'ObjectPattern') return;
            if (aliases(value, sourceCode, isGlobalBase)) checkPattern(pattern, 'global', report);
            else if (aliases(value, sourceCode, isNavigatorBase)) checkPattern(pattern, 'navigator', report);
          },
          'Program:exit'() {
            for (const scope of sourceCode.scopeManager.scopes) {
              for (const ref of scope.references) {
                const name = ref.identifier.name;
                if (!GLOBAL_KEYS.has(name) || ref.isValueReference === false || inTypeQuery(ref.identifier)) continue;
                if (ref.resolved && ref.resolved.defs.length > 0) continue;
                report(ref.identifier, name);
              }
            }
          },
        };
      },
    },
  },
};

/**
 * Flat-config blocks for one ESLint root. `root` is that config's directory
 * relative to the repository ('' or 'frontend-app/'). `scope` is the
 * repository-relative prefix of the files that `files` covers.
 */
export function frontendIoOwnerConfigs({ root, scope, files, ignores = [] }) {
  const rule = 'prks-io/single-io-owner';
  const owners = IO_OWNERS
    .filter((owner) => owner.file.startsWith(scope))
    .map((owner) => ({
      files: [owner.file.slice(root.length)],
      rules: { [rule]: ['error', { allow: owner.allow }] },
    }));
  return [
    { files, ignores, plugins: { 'prks-io': frontendIoOwnerPlugin }, rules: { [rule]: ['error', { allow: [] }] } },
    ...owners,
  ];
}
