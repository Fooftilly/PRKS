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

// The base kinds ('global', 'navigator') an expression can reach. It follows
// the aliases the frontend uses: `const nav = navigator`, `x ? self : globalThis`,
// destructuring, defaults, later assignments, parameters and IIFE arguments.
// A value can reach both kinds, as in `cond ? globalThis : navigator`.
//
// Bindings can depend on each other in cycles, so the result is a fixed
// point: each round evaluates every reachable binding once, a binding still
// in progress contributes what is known so far, and rounds repeat until no
// binding gains a kind. Kinds only grow and there are two, so this ends fast.
function kindsOf(node, sourceCode) {
  const state = { known: new Map(), round: new Set(), changed: true };
  let kinds = new Set();
  while (state.changed) {
    state.changed = false;
    state.round = new Set();
    kinds = evaluate(node, sourceCode, state);
  }
  return kinds;
}

function evaluate(node, sourceCode, state) {
  node = unwrap(node);
  if (!node) return new Set();
  const follow = (child) => evaluate(child, sourceCode, state);
  switch (node.type) {
    case 'ConditionalExpression':
      return new Set([...follow(node.consequent), ...follow(node.alternate)]);
    case 'LogicalExpression':
      return new Set([...follow(node.left), ...follow(node.right)]);
    case 'MemberExpression':
      return pathKinds(follow(node.object), [memberKey(node)]);
    case 'Identifier': {
      const binding = resolve(node, sourceCode);
      if (binding === 'global') {
        if (GLOBAL_NAMES.has(node.name)) return new Set(['global']);
        return new Set(node.name === 'navigator' ? ['navigator'] : []);
      }
      const kinds = new Set();
      // Every binding and write counts: over-reporting is safe, a bypass is not.
      for (const target of binding ?? []) {
        if (!state.round.has(target)) {
          state.round.add(target);
          const known = state.known.get(target) ?? new Set();
          state.known.set(target, known);
          for (const [pattern, value] of bindingSources(target)) {
            const path = patternPath(pattern, target);
            if (!path) continue;
            for (const kind of pathKinds(follow(value), path)) {
              if (!known.has(kind)) {
                known.add(kind);
                state.changed = true;
              }
            }
          }
        }
        for (const kind of state.known.get(target)) kinds.add(kind);
      }
      return kinds;
    }
    default:
      return new Set();
  }
}

/**
 * The binding identifiers and writes `id` refers to, 'global' for a browser
 * global, or null. Script code resolves through ESLint scopes. A Vue template
 * expression resolves lexically: template function locals first, then
 * `v-for` and slot-scope variables, then `<script setup>` bindings. A template
 * never reaches browser globals such as `window` or `fetch`.
 */
function resolve(id, sourceCode) {
  const container = templateContainer(id);
  if (!container) {
    const variable = findVariable(id.name, sourceCode.getScope(id));
    return !variable || variable.defs.length === 0 ? 'global' : variableTargets(variable);
  }
  const local = templateLocal(id, container);
  if (local) return local;
  const reference = container.references?.find((ref) => ref.id === id);
  if (!reference || reference.variable) return null;
  const globalScope = sourceCode.scopeManager.globalScope;
  const scriptScope = globalScope.childScopes.find((scope) => scope.type === 'module') ?? globalScope;
  const variable = scriptScope.set.get(id.name);
  return variable && variable.defs.length > 0 ? variableTargets(variable) : null;
}

function variableTargets(variable) {
  return [...variable.defs.map((def) => def.name),
    ...variable.references.filter((ref) => ref.isWrite()).map((ref) => ref.identifier)];
}

function templateContainer(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'VExpressionContainer') return current;
  }
  return null;
}

/**
 * The template function or block that declares `id`, or null when the name is
 * free in the expression. `let` and `const` bind in their block; parameters
 * and `var` bind in their function.
 */
function templateScope(id, container) {
  for (let node = id.parent; node && node !== container; node = node.parent) {
    if (isFunction(node) && (node.params.some((param) => findBinding(param, id.name)) || declaresVar(node.body, id.name))) {
      return node;
    }
    if (node.type === 'BlockStatement' && declaresLexical(node.body, id.name)) return node;
    // An inline handler with statements (`@click="const n = nav; ..."`) is a function body without a wrapper.
    if (node.type === 'VOnExpression' &&
      (declaresLexical(node.body, id.name) || node.body.some((statement) => declaresVar(statement, id.name)))) {
      return node;
    }
  }
  return null;
}

/** Whether a `let` or `const` among `statements` binds `name`. */
function declaresLexical(statements, name) {
  return statements.some((statement) => statement.type === 'VariableDeclaration' && statement.kind !== 'var' &&
    statement.declarations.some((declarator) => findBinding(declarator.id, name)));
}

/** The binding identifiers and writes of the template local `id` refers to, or null. */
function templateLocal(id, container) {
  const scope = templateScope(id, container);
  if (!scope) return null;
  const targets = [];
  walk(scope, (child) => {
    if (child.type === 'Identifier' && child.name === id.name && bindingSources(child).length &&
      templateScope(child, container) === scope) targets.push(child);
  });
  return targets;
}

/** Whether a `var` under `body`, outside nested functions, binds `name`. */
function declaresVar(body, name) {
  let found = false;
  walk(body, (child) => {
    if (child.type === 'VariableDeclaration' && child.kind === 'var' &&
      child.declarations.some((declarator) => findBinding(declarator.id, name))) found = true;
  }, isFunction);
  return found;
}

/** Calls `visit` on every node under `node`, without entering nodes `stop` accepts. */
function walk(node, visit, stop = () => false) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'tokens' || key === 'comments' || key === 'loc' || key === 'range') continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child.type === 'string' && !stop(child)) walk(child, visit, stop);
    }
  }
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

// `typeof fetch` in a TypeScript type names the type only; it reads nothing at run time.
function inTypeQuery(node) {
  let current = node.parent;
  while (current && current.type === 'TSQualifiedName') current = current.parent;
  return Boolean(current && current.type === 'TSTypeQuery');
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
  let callee = fn;
  while (callee.parent && unwrap(callee.parent) !== callee.parent && callee.parent.expression === callee) callee = callee.parent;
  const call = callee.parent;
  if (!call || call.type !== 'CallExpression' || call.callee !== callee) return null;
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
          for (const kind of kindsOf(value, sourceCode)) checkPattern(pattern, kind, report);
        };
        // Script code and Vue template expressions share these visitors; `resolve` tells them apart.
        const visitor = {
          MemberExpression(node) {
            const key = memberKey(node);
            const kinds = kindsOf(node.object, sourceCode);
            if (GLOBAL_KEYS.has(key) && kinds.has('global')) report(node, key);
            else if (key === 'locks' && kinds.has('navigator')) report(node, 'navigator.locks');
          },
          'VariableDeclarator, AssignmentExpression, AssignmentPattern'(node) {
            const pattern = node.type === 'VariableDeclarator' ? node.id : node.left;
            const value = node.type === 'VariableDeclarator' ? node.init : node.right;
            checkSource(pattern, value);
          },
          'FunctionExpression, ArrowFunctionExpression'(fn) {
            for (const param of fn.params) checkSource(param, iifeArgument(fn, param));
          },
        };
        const scriptVisitor = {
          ...visitor,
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
        return vue ? vue(visitor, scriptVisitor) : scriptVisitor;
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
