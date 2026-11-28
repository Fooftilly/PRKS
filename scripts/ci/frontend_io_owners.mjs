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
// navigator: `const nav = navigator`, `x ? self : globalThis`, destructuring,
// defaults, later assignments and the `(function (root) { ... })(window)` wrapper.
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
      return variableHasKind(variable, baseKind(isBase), sourceCode, depth);
    }
    default:
      return false;
  }
}

// Every binding and write counts: over-reporting is safe, a bypass is not.
function variableHasKind(variable, kind, sourceCode, depth) {
  const targets = [...variable.defs.map((def) => def.name),
    ...variable.references.filter((ref) => ref.isWrite()).map((ref) => ref.identifier)];
  return targets.some((target) => bindingSources(target).some(([pattern, value]) =>
    destructuredKinds(pattern, target, value, sourceCode, depth + 1).has(kind)));
}

/**
 * A Vue template reaches script setup bindings, never browser globals such as
 * `window` or `fetch`. A `v-for` or slot-scope variable shadows a binding.
 */
function templateBinding(id, sourceCode) {
  let container = id.parent;
  while (container && container.type !== 'VExpressionContainer') container = container.parent;
  const reference = container?.references?.find((ref) => ref.id === id);
  if (!reference || reference.variable) return null;
  const globalScope = sourceCode.scopeManager.globalScope;
  const scriptScope = globalScope.childScopes.find((scope) => scope.type === 'module') ?? globalScope;
  const variable = scriptScope.set.get(id.name);
  return variable && variable.defs.length > 0 ? variable : null;
}

/** The base kinds a template expression reaches through script setup bindings. */
function templateKinds(node, sourceCode, depth = 0) {
  node = unwrap(node);
  const kinds = new Set();
  if (!node || depth > 6) return kinds;
  if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
    const [a, b] = node.type === 'LogicalExpression' ? [node.left, node.right] : [node.consequent, node.alternate];
    return new Set([...templateKinds(a, sourceCode, depth + 1), ...templateKinds(b, sourceCode, depth + 1)]);
  }
  if (node.type === 'Identifier') {
    const local = templateLocalBinding(node);
    if (local) return templateBindingKinds(local, sourceCode, depth + 1);
    const variable = templateBinding(node, sourceCode);
    for (const kind of ['global', 'navigator']) {
      if (variable && variableHasKind(variable, kind, sourceCode, depth)) kinds.add(kind);
    }
  } else if (node.type === 'MemberExpression') {
    return pathKinds(templateKinds(node.object, sourceCode, depth + 1), [memberKey(node)]);
  }
  return kinds;
}

/** The binding identifier in `pattern` named `name`, or null. */
function findBinding(pattern, name) {
  if (!pattern) return null;
  if (pattern.type === 'Identifier') return pattern.name === name ? pattern : null;
  if (pattern.type === 'AssignmentPattern') return findBinding(pattern.left, name);
  if (pattern.type === 'RestElement') return findBinding(pattern.argument, name);
  if (pattern.type === 'ArrayPattern') return pattern.elements.reduce((found, el) => found ?? findBinding(el, name), null);
  if (pattern.type !== 'ObjectPattern') return null;
  return pattern.properties.reduce((found, property) =>
    found ?? findBinding(property.type === 'Property' ? property.value : property, name), null);
}

/** The parameter binding of a function inside the template expression that declares `id`. */
function templateLocalBinding(id) {
  for (let node = id.parent; node && node.type !== 'VExpressionContainer'; node = node.parent) {
    if (!isFunction(node)) continue;
    for (const param of node.params) {
      const binding = findBinding(param, id.name);
      if (binding) return binding;
    }
  }
  return null;
}

function templateBindingKinds(binding, sourceCode, depth) {
  const kinds = new Set();
  for (const [pattern, value] of bindingSources(binding)) {
    const path = patternPath(pattern, binding);
    if (path) for (const kind of pathKinds(templateKinds(value, sourceCode, depth), path)) kinds.add(kind);
  }
  return kinds;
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

// The base kinds ('global', 'navigator') that `init` can reach. A value can
// reach both, as in `typeof navigator === 'undefined' ? globalThis : navigator`.
function baseKinds(init, sourceCode, depth) {
  const kinds = new Set();
  if (aliases(init, sourceCode, isGlobalBase, depth)) kinds.add('global');
  if (aliases(init, sourceCode, isNavigatorBase, depth)) kinds.add('navigator');
  return kinds;
}

// `const { navigator: nav } = window` binds a base only when the key path
// stays on a global object or its navigator. Each reachable kind is followed.
function destructuredKinds(pattern, target, init, sourceCode, depth) {
  const path = patternPath(pattern, target);
  return path ? pathKinds(baseKinds(init, sourceCode, depth), path) : new Set();
}

/** The base kinds left after reading each key of `path` from a value of `kinds`. */
function pathKinds(kinds, path) {
  for (const key of path) {
    const next = new Set();
    if (kinds.has('global') && GLOBAL_NAMES.has(key)) next.add('global');
    if (kinds.has('global') && key === 'navigator') next.add('navigator');
    kinds = next;
  }
  return kinds;
}

function isFunction(node) {
  return ['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration'].includes(node.type);
}

/** The argument an immediately called function receives for `param`. */
function iifeArgument(fn, param) {
  const call = fn.parent;
  if (!call || call.type !== 'CallExpression' || unwrap(call.callee) !== fn) return null;
  return call.arguments[fn.params.indexOf(param)] ?? null;
}

/**
 * Each [pattern, value] pair that can bind `id`: a declaration, a plain,
 * logical or destructuring assignment, a default value, or an IIFE argument.
 * Array patterns are not followed.
 */
function bindingSources(id) {
  const sources = [];
  let child = id;
  for (let node = id.parent; node; child = node, node = node.parent) {
    if (node.type === 'AssignmentPattern' && node.left === child) {
      sources.push([child, node.right]);
    } else if (node.type === 'AssignmentExpression' && node.left === child) {
      return [...sources, [child, node.right]];
    } else if (node.type === 'VariableDeclarator' && node.id === child) {
      return node.init ? [...sources, [child, node.init]] : sources;
    } else if (isFunction(node) && node.params.includes(child)) {
      const argument = iifeArgument(node, child);
      return argument ? [...sources, [child, argument]] : sources;
    } else if (!(node.type === 'Property' && node.value === child) && node.type !== 'ObjectPattern') {
      return sources;
    }
  }
  return sources;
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
        // The AssignmentPattern visitor checks a default value on its own.
        const checkSource = (pattern, value) => {
          if (pattern.type === 'AssignmentPattern') pattern = pattern.left;
          if (!value || pattern.type !== 'ObjectPattern') return;
          for (const kind of baseKinds(value, sourceCode, 0)) checkPattern(pattern, kind, report);
        };
        const checkTemplateSource = (pattern, value) => {
          if (pattern.type === 'AssignmentPattern') pattern = pattern.left;
          if (!value || pattern.type !== 'ObjectPattern') return;
          for (const kind of templateKinds(value, sourceCode)) checkPattern(pattern, kind, report);
        };
        const templateVisitor = {
          MemberExpression(node) {
            const key = memberKey(node);
            const kinds = templateKinds(node.object, sourceCode);
            if (GLOBAL_KEYS.has(key) && kinds.has('global')) report(node, key);
            else if (key === 'locks' && kinds.has('navigator')) report(node, 'navigator.locks');
          },
          'AssignmentExpression, AssignmentPattern'(node) {
            checkTemplateSource(node.left, node.right);
          },
          'FunctionExpression, ArrowFunctionExpression'(fn) {
            for (const param of fn.params) checkTemplateSource(param, iifeArgument(fn, param));
          },
        };
        const scriptVisitor = {
          MemberExpression(node) {
            const key = memberKey(node);
            if (GLOBAL_KEYS.has(key) && aliases(node.object, sourceCode, isGlobalBase)) {
              report(node, key);
            } else if (key === 'locks' && aliases(node.object, sourceCode, isNavigatorBase)) {
              report(node, 'navigator.locks');
            }
          },
          'VariableDeclarator, AssignmentExpression, AssignmentPattern'(node) {
            const pattern = node.type === 'VariableDeclarator' ? node.id : node.left;
            const value = node.type === 'VariableDeclarator' ? node.init : node.right;
            checkSource(pattern, value);
          },
          'FunctionExpression, ArrowFunctionExpression'(fn) {
            for (const param of fn.params) checkSource(param, iifeArgument(fn, param));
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
        const vue = sourceCode.parserServices?.defineTemplateBodyVisitor;
        return vue ? vue(templateVisitor, scriptVisitor) : scriptVisitor;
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
