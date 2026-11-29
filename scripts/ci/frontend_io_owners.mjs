// Shared by legacy JavaScript and Vue/TypeScript ESLint configurations (#1467).
// Each browser network, IndexedDB and Web Locks entry point has one owner.
// A file that is not listed here MUST reach these APIs through an owner.

import { LEGACY_NAMES, SEMICOLON_NAMES } from './html_entity_names.mjs';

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

export function memberKey(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
  return null;
}

export function unwrap(node) {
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
//
// With `typedWindows`, a binding whose TypeScript annotation names `Window` or
// `typeof globalThis` is a global too, as in `function register(target: Window)`.
// `callKinds(call)`, when given, answers the kinds a call returns.
export function kindsOf(node, sourceCode, { typedWindows = false, callKinds = null } = {}) {
  const state = { known: new Map(), round: new Set(), changed: true, typedWindows, callKinds };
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
    case 'CallExpression':
      return state.callKinds ? state.callKinds(node) : new Set();
    case 'Identifier':
      return identifierKinds(node, sourceCode, state, follow);
    default:
      return new Set();
  }
}

function identifierKinds(node, sourceCode, state, follow) {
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
      const gain = (kind) => {
        if (known.has(kind)) return;
        known.add(kind);
        state.changed = true;
      };
      if (state.typedWindows && namesWindowType(target.typeAnnotation?.typeAnnotation)) gain('global');
      for (const [pattern, value] of bindingSources(target)) {
        const path = patternPath(pattern, target);
        if (path) for (const kind of pathKinds(follow(value), path)) gain(kind);
      }
    }
    for (const kind of state.known.get(target)) kinds.add(kind);
  }
  return kinds;
}

function namesWindowType(type) {
  if (!type) return false;
  if (type.type === 'TSIntersectionType' || type.type === 'TSUnionType') return type.types.some(namesWindowType);
  if (type.type === 'TSTypeReference') return type.typeName.type === 'Identifier' && type.typeName.name === 'Window';
  if (type.type === 'TSTypeQuery') return type.exprName.type === 'Identifier' && GLOBAL_NAMES.has(type.exprName.name);
  return false;
}

/**
 * The binding identifiers and writes `id` refers to, 'global' for a browser
 * global, or null. Script code resolves through ESLint scopes. A Vue template
 * expression resolves through a scope analysis of that expression; a name it
 * leaves free goes to `v-for` and slot-scope variables, then to
 * `<script setup>` bindings. A template never reaches browser globals such as
 * `window` or `fetch`.
 */
function resolve(id, sourceCode) {
  const container = templateContainer(id);
  if (!container) {
    const variable = findVariable(id.name, sourceCode.getScope(id));
    return !variable || variable.defs.length === 0 ? 'global' : variableTargets(variable);
  }
  const locals = templateLocals(container, sourceCode);
  if (locals?.has(id)) return locals.get(id);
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

export function templateContainer(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'VExpressionContainer') return current;
  }
  return null;
}

// The script parser of each linted file (`parserOptions.parser` for a Vue SFC),
// used to analyze the scopes of template expressions.
const scriptParsers = new WeakMap();

/** Keeps the script parser of the file that `context` lints, for the template analysis. */
export function useScriptParser(context) {
  const scriptParser = context.languageOptions?.parserOptions?.parser;
  if (scriptParser && typeof scriptParser.parseForESLint === 'function') scriptParsers.set(context.sourceCode, scriptParser);
}
const templateAnalyses = new WeakMap();

/**
 * Template identifiers that a local of the container's expression binds,
 * mapped to the binding identifiers and writes of that local. The expression
 * is parsed again as a script, so its scopes come from the same scope
 * manager ESLint uses: function parameters, `var`, block `let`/`const`, loop
 * heads, `catch` parameters, class and function declarations.
 *
 * Vue decodes character references (`&amp;&amp;`, `&quot;`) before it parses
 * a directive value, so the source is decoded the same way, with a map from
 * each decoded character to its source offset. The result is null when a
 * reference cannot be decoded exactly, the second parse fails, or its
 * identifiers differ from the template AST in either direction: the caller
 * then reports the expression instead of guessing.
 */
export function templateLocals(container, sourceCode) {
  if (templateAnalyses.has(container)) return templateAnalyses.get(container);
  let locals;
  try {
    locals = analyzeTemplate(container, sourceCode);
  } catch {
    // An unexpected template AST shape is reported, not a lint crash.
    locals = null;
  }
  templateAnalyses.set(container, locals);
  return locals;
}

function analyzeTemplate(container, sourceCode) {
  const expression = container.expression;
  if (!expression) return new Map();
  if (!scriptParsers.has(sourceCode)) return null;
  const segments = templateSegments(expression);
  if (!segments) return null;
  const locals = new Map();
  for (const segment of segments) {
    const found = analyzeSegment(segment, container, sourceCode);
    if (!found) return null;
    for (const [id, targets] of found) locals.set(id, targets);
  }
  return locals;
}

/**
 * The parts of a template expression that are analyzed as scripts, or null
 * for a form the rule does not know. A `v-for` iterator is an expression. The
 * `v-for` aliases and the slot-scope parameters are the parameters of an arrow
 * function, so a default value sees the parameters before it. An omitted
 * alias (`(, key) in items`) is null in the template AST.
 */
function templateSegments(expression) {
  const params = (nodes) => (nodes.length === 0 ? [] : [{ form: 'params', nodes }]);
  if (expression.type === 'VOnExpression') return [{ form: 'statements', nodes: [expression] }];
  if (expression.type === 'VForExpression') {
    return [{ form: 'expression', nodes: [expression.right] }, ...params(expression.left)];
  }
  if (expression.type === 'VSlotScopeExpression') return params(expression.params);
  if (expression.type.startsWith('V')) return null;
  return [{ form: 'expression', nodes: [expression] }];
}

// A plain expression is parenthesized so that `{ ... }` stays an object.
const SEGMENT_TEXT = {
  statements: (text) => text,
  expression: (text) => `(${text})`,
  params: (text) => `(${text}) => 0`,
};

// `at` value of a character that the rule adds and that has no source offset.
const SYNTHETIC = -1;

/**
 * The decoded text of the segment's nodes, joined by `, `, with `at` as in
 * `decodeReferences`, or null. An omitted alias becomes a placeholder
 * parameter whose name the source does not hold; its characters are synthetic.
 */
function segmentText(segment, source, inAttribute) {
  let text = '';
  const at = [];
  const synthetic = (part) => {
    text += part;
    at.push(...Array.from(part, () => SYNTHETIC));
  };
  let placeholders = 0;
  for (const [index, node] of segment.nodes.entries()) {
    if (index > 0) synthetic(', ');
    if (!node) {
      let name;
      do name = `prksOmitted${placeholders++}`; while (source.includes(name));
      synthetic(name);
      continue;
    }
    const decoded = decodeReferences(source, node.range[0], node.range[1], inAttribute);
    if (!decoded) return null;
    text += decoded.text;
    at.push(...decoded.at.slice(0, -1));
  }
  at.push(SYNTHETIC);
  return { text, at };
}

function analyzeSegment(segment, container, sourceCode) {
  const locals = new Map();
  const parser = scriptParsers.get(sourceCode);
  const decoded = segmentText(segment, sourceCode.text, container.parent?.type === 'VAttribute');
  if (!decoded) return null;
  const prefix = segment.form === 'statements' ? 0 : 1;
  let ast;
  let scopeManager;
  try {
    ({ ast, scopeManager } = parser.parseForESLint(SEGMENT_TEXT[segment.form](decoded.text), {
      ecmaVersion: 'latest', sourceType: 'script', range: true, loc: true, filePath: 'template-expression.ts',
    }));
  } catch {
    return null;
  }
  if (!ast || !scopeManager) return null;
  const byStart = new Map();
  for (const root of segment.nodes) {
    if (!root) continue;
    walk(root, (node) => {
      if (node.type === 'Identifier') byStart.set(node.range[0], node);
    });
  }
  const isPlaceholder = (node) => decoded.at[node.range[0] - prefix] === SYNTHETIC;
  const toTemplate = (node) => {
    const id = byStart.get(decoded.at[node.range[0] - prefix]);
    return id && id.name === node.name ? id : null;
  };
  // Both parses must hold the same identifiers at the same places, both ways.
  // A shorthand property holds one identifier twice, so places are compared, not nodes.
  // A placeholder is only a parameter, so a reference to it or a write to it gives null below.
  const parsed = new Set();
  let matched = true;
  walk(ast, (node) => {
    if (node.type !== 'Identifier' || isPlaceholder(node)) return;
    const id = toTemplate(node);
    if (id) parsed.add(id);
    else matched = false;
  });
  if (!matched || parsed.size !== byStart.size) return null;
  for (const scope of scopeManager.scopes) {
    for (const ref of scope.references) {
      const id = toTemplate(ref.identifier);
      // Every reference of the second parse has its twin in the template AST.
      if (!id) return null;
      const variable = ref.resolved;
      if (!variable || variable.defs.length === 0) continue;
      const targets = variableTargets(variable).map(toTemplate);
      if (targets.includes(null)) return null;
      locals.set(id, targets);
    }
  }
  return locals;
}

const CHARACTER_REFERENCES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const NAMED_REFERENCES = new Set([...SEMICOLON_NAMES.map((name) => `${name};`), ...LEGACY_NAMES]);
const NAME_LENGTHS = [...new Set([...NAMED_REFERENCES].map((name) => name.length))].sort((a, b) => b - a);

/** The longest named reference at the start of `text`, as the Vue tokenizer matches it; or null. */
function namedReference(text) {
  for (const length of NAME_LENGTHS) {
    const name = text.slice(0, length);
    if (NAMED_REFERENCES.has(name)) return name;
  }
  return null;
}

/**
 * The text of `source` from `start` to `end` with character references
 * decoded, and `at[i]`, the source offset of decoded character `i`; or null.
 * An `&` that starts no known name stays literal, as in the Vue tokenizer.
 * In an attribute, a name without `;` that an alphanumeric or `=` follows
 * also stays literal. Only the named references above and numeric references
 * to printable ASCII, each with its `;`, are decoded. Any other reference
 * (`&NewLine;`, `&lsquo;`, a name or number without `;`) gives null, because
 * the rule cannot decode it the way Vue does.
 */
function decodeReferences(source, start, end, inAttribute) {
  let text = '';
  const at = [];
  const literal = (i) => {
    text += source[i];
    at.push(i);
  };
  for (let i = start; i < end;) {
    if (source[i] !== '&' || !/[#A-Za-z0-9]/.test(source[i + 1] ?? '')) {
      literal(i);
      i += 1;
      continue;
    }
    if (source[i + 1] !== '#') {
      const name = namedReference(source.slice(i + 1, end));
      const next = source[i + 1 + (name?.length ?? 0)] ?? '';
      if (!name || (inAttribute && !name.endsWith(';') && /[A-Za-z0-9=]/.test(next))) {
        literal(i);
        i += 1;
        continue;
      }
      const value = name.endsWith(';') ? CHARACTER_REFERENCES[name.slice(0, -1)] ?? null : null;
      if (value === null) return null;
      at.push(i);
      text += value;
      i += 1 + name.length;
      continue;
    }
    const match = /^&#(?:(\d+)|[xX]([0-9a-fA-F]+));/.exec(source.slice(i, end));
    const code = match ? (match[1] ? Number(match[1]) : Number.parseInt(match[2], 16)) : null;
    if (code === null || code < 0x20 || code > 0x7e) return null;
    at.push(i);
    text += String.fromCharCode(code);
    i += match[0].length;
  }
  at.push(end);
  return { text, at };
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

// `typeof fetch` in a TypeScript type names the type only; it reads nothing at run time.
export function inTypeQuery(node) {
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
          unanalyzed: 'The browser I/O owner check cannot analyze this template expression. ' +
            'Move the handler into <script setup>.',
        },
      },
      create(context) {
        const allow = new Set(context.options[0]?.allow ?? []);
        const sourceCode = context.sourceCode;
        useScriptParser(context);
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
        // A template expression the rule cannot analyze fails closed.
        const templateVisitor = {
          VExpressionContainer(node) {
            if (templateLocals(node, sourceCode) === null) context.report({ node, messageId: 'unanalyzed' });
          },
        };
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
        return vue ? vue({ ...visitor, ...templateVisitor }, scriptVisitor) : scriptVisitor;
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
