// Classic/Vue window crossings (#1467). `frontend-app/env.d.ts` declares each
// name that one world publishes on `window` and the other reads:
// `PrksClassicGlobals` for classic publications that Vue reads,
// `PrksVueGlobals` for Vue publications that classic code reads, and
// `PrksVendorGlobals` for vendor scripts that Vue reads.
// `frontend-app/src/bridge-crossings.test.ts` runs the collector below over
// both trees and checks every access against those declarations.

import { dirname, resolve } from 'node:path';
import { kindsOf, memberKey, unwrap, inTypeQuery } from './frontend_io_owners.mjs';

export const CLASSIC_DECLARATIONS = 'PrksClassicGlobals';
export const VUE_DECLARATIONS = 'PrksVueGlobals';
export const VENDOR_DECLARATIONS = 'PrksVendorGlobals';

const ALIAS_KEYS = new Set(['window', 'globalThis', 'self', 'navigator']);

function findVariable(node, sourceCode) {
  for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
  }
  return null;
}

const literal = (value) => ({ type: 'Literal', value });

function objectKeysCall(node) {
  node = unwrap(node);
  return node && node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
    unwrap(node.callee.object)?.type === 'Identifier' && unwrap(node.callee.object).name === 'Object' &&
    memberKey(node.callee) === 'keys' ? node.arguments[0] : null;
}

/** The function a call of `fn` names: its declaration or its `const` binding, or null. */
function functionVariable(fn, sourceCode) {
  if (fn.type === 'FunctionDeclaration' && fn.id) return findVariable(fn.id, sourceCode);
  const parent = fn.parent;
  if (parent && parent.type === 'VariableDeclarator' && parent.init === fn && parent.id.type === 'Identifier') {
    return findVariable(parent.id, sourceCode);
  }
  return null;
}

/**
 * Every value `node` can hold, as AST nodes: literals, object literals and
 * the like, followed through bindings, conditionals, the members of object
 * literals, `Object.keys(o).forEach((k) => ...)` keys, literal-union parameter
 * types and the arguments at each call of a local function. Null when a value
 * comes from anywhere else.
 */
function valuesOf(node, sourceCode, seen = new Set()) {
  node = unwrap(node);
  if (!node || seen.has(node)) return node ? [] : null;
  seen.add(node);
  const follow = (child) => valuesOf(child, sourceCode, seen);
  const union = (parts) => (parts.includes(null) ? null : parts.flat());
  switch (node.type) {
    case 'Literal':
    case 'ObjectExpression':
      return [node];
    case 'TemplateLiteral':
      return node.expressions.length === 0 ? [literal(node.quasis[0].value.cooked)] : null;
    case 'ConditionalExpression':
      return union([follow(node.consequent), follow(node.alternate)]);
    case 'LogicalExpression':
      return node.operator === '&&' ? follow(node.right) : union([follow(node.left), follow(node.right)]);
    case 'MemberExpression': {
      const objects = follow(node.object);
      if (!objects || objects.some((value) => value.type !== 'ObjectExpression')) return null;
      const key = memberKey(node);
      const parts = [];
      for (const object of objects) {
        for (const property of object.properties) {
          if (property.type !== 'Property') return null;
          const name = !property.computed && property.key.type === 'Identifier' ? property.key.name
            : property.key.type === 'Literal' ? property.key.value : null;
          if (name === null) return null;
          if (key === null || key === undefined || key === name) parts.push(follow(property.value));
        }
      }
      return union(parts);
    }
    case 'Identifier': {
      const variable = findVariable(node, sourceCode);
      if (!variable || variable.defs.length === 0) return null;
      const parts = [];
      for (const def of variable.defs) parts.push(definitionValues(def, follow, sourceCode));
      for (const ref of variable.references) {
        if (!ref.isWrite() || ref.init) continue;
        const write = ref.identifier.parent;
        parts.push(write.type === 'AssignmentExpression' && write.left === ref.identifier ? follow(write.right) : null);
      }
      return union(parts);
    }
    default:
      return null;
  }
}

function definitionValues(def, follow, sourceCode) {
  if (def.type === 'Variable') {
    return def.node.id === def.name && def.node.init ? follow(def.node.init) : null;
  }
  if (def.type !== 'Parameter') return null;
  const fn = def.node;
  const index = fn.params.findIndex((param) => param === def.name ||
    (param.type === 'AssignmentPattern' && param.left === def.name));
  if (index < 0) return null;
  const type = def.name.typeAnnotation?.typeAnnotation;
  const members = type && type.type === 'TSUnionType' ? type.types : type ? [type] : [];
  if (members.length && members.every((member) => member.type === 'TSLiteralType' && typeof member.literal.value === 'string')) {
    return members.map((member) => literal(member.literal.value));
  }
  // `Object.keys(api).forEach(function (k) { ... })`: `k` is each key of `api`.
  const call = fn.parent;
  if (index === 0 && call && call.type === 'CallExpression' && call.arguments[0] === fn &&
    call.callee.type === 'MemberExpression' && memberKey(call.callee) === 'forEach') {
    const source = objectKeysCall(call.callee.object);
    const objects = source ? follow(source) : null;
    if (!objects || objects.some((value) => value.type !== 'ObjectExpression')) return null;
    return objects.flatMap((object) => object.properties.map((property) =>
      (property.type === 'Property' && !property.computed && property.key.type === 'Identifier'
        ? literal(property.key.name) : property.type === 'Property' && property.key.type === 'Literal'
          ? literal(property.key.value) : literal(null))));
  }
  const variable = functionVariable(fn, sourceCode);
  if (!variable) return null;
  const parts = [];
  for (const ref of variable.references) {
    if (ref.init) continue;
    const site = ref.identifier.parent;
    if (site.type !== 'CallExpression' || site.callee !== ref.identifier) return null;
    const argument = site.arguments[index];
    parts.push(argument ? follow(argument) : [literal(undefined)]);
  }
  return parts.length && !parts.includes(null) ? parts.flat() : null;
}

/** The names a computed key can be, or null when the collector cannot tell. */
function keyNames(node, sourceCode) {
  const values = valuesOf(node, sourceCode);
  if (!values || values.some((value) => value.type !== 'Literal' || typeof value.value !== 'string')) return null;
  return [...new Set(values.map((value) => value.value))];
}

function propertyName(property) {
  if (property.type !== 'Property') return null;
  if (!property.computed && property.key.type === 'Identifier') return property.key.name;
  return property.key.type === 'Literal' && typeof property.key.value === 'string' ? property.key.value : null;
}

const isFunction = (node) => node && ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);

/** The return values of `fn`, not those of functions nested in it. */
function returnValues(fn) {
  if (fn.type === 'ArrowFunctionExpression' && fn.expression) return [fn.body];
  const values = [];
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ReturnStatement') values.push(node.argument);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range') continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string' && !isFunction(child)) visit(child);
      }
    }
  };
  visit(fn.body);
  return values;
}

/**
 * An ESLint plugin whose `collect` rule pushes one record per window access
 * into `records`: `{ file, line, name, access }`, where `access` is 'read',
 * 'write', 'unresolved' (a computed key whose names the collector cannot
 * tell, with `name` null) or 'accessor' (an exported function that returns
 * the window; pass them back as `accessors`, `file#name`, to a later run).
 * Window aliases follow `kindsOf`, including parameters typed as `Window` and
 * calls of functions that return the window. A classic script's top-level `var` or
 * function is a write; a name that no scope declares is a bare read or write.
 */
export function createCrossingCollector(records, { accessors = new Set() } = {}) {
  const rule = {
    meta: { type: 'problem', schema: [] },
    create(context) {
      const sourceCode = context.sourceCode;
      const file = context.filename;
      const add = (name, access, node) => records.push({ file, line: node.loc.start.line, name, access });
      const visiting = new Set();
      // A call returns the window when its local function returns a window alias on every
      // path, or when it calls an accessor that another file exports (`accessors`).
      const returnsWindow = (fn) => {
        if (visiting.has(fn)) return false;
        visiting.add(fn);
        try {
          const values = returnValues(fn);
          return values.length > 0 && values.every((value) => value && isWindow(value));
        } finally {
          visiting.delete(fn);
        }
      };
      const callKinds = (call) => {
        const callee = unwrap(call.callee);
        if (!callee || callee.type !== 'Identifier') return new Set();
        const variable = findVariable(callee, sourceCode);
        const def = variable && variable.defs.length === 1 ? variable.defs[0] : null;
        if (!def) return new Set();
        let global = false;
        if (def.type === 'FunctionName') global = returnsWindow(def.node);
        else if (def.type === 'Variable' && def.node.id === def.name && isFunction(def.node.init)) global = returnsWindow(def.node.init);
        else if (def.type === 'ImportBinding' && def.node.type === 'ImportSpecifier' && def.parent.source.value.startsWith('.')) {
          const base = resolve(dirname(file), def.parent.source.value);
          const name = def.node.imported.name;
          global = [base, `${base}.ts`, `${base}.vue`, `${base}/index.ts`].some((path) => accessors.has(`${path}#${name}`));
        }
        return new Set(global ? ['global'] : []);
      };
      const isWindow = (node) => kindsOf(node, sourceCode, { typedWindows: true, callKinds }).has('global');
      const addKeys = (names, access, node) => {
        if (!names) add(null, 'unresolved', node);
        else for (const name of names) if (!ALIAS_KEYS.has(name)) add(name, access, node);
      };
      const addObjectKeys = (object, node) => {
        const objects = valuesOf(object, sourceCode);
        if (!objects || objects.some((value) => value.type !== 'ObjectExpression')) return add(null, 'unresolved', node);
        for (const value of objects) {
          for (const property of value.properties) {
            if (property.type === 'SpreadElement') addObjectKeys(property.argument, property);
            else addKeys(propertyName(property) === null ? null : [propertyName(property)], 'write', property);
          }
        }
      };
      return {
        MemberExpression(node) {
          if (!isWindow(node.object)) return;
          const key = memberKey(node);
          const names = key === null || key === undefined ? keyNames(node.property, sourceCode) : [key];
          let top = node;
          while (top.parent && unwrap(top.parent) !== top.parent && top.parent.expression === top) top = top.parent;
          const parent = top.parent;
          const write = (parent.type === 'AssignmentExpression' && parent.left === top) ||
            parent.type === 'UpdateExpression' || (parent.type === 'UnaryExpression' && parent.operator === 'delete');
          addKeys(names, write ? 'write' : 'read', node);
        },
        BinaryExpression(node) {
          if (node.operator === 'in' && isWindow(node.right)) addKeys(keyNames(node.left, sourceCode), 'read', node);
        },
        VariableDeclarator(node) {
          if (node.id.type !== 'ObjectPattern' || !node.init || !isWindow(node.init)) return;
          for (const property of node.id.properties) {
            const name = propertyName(property);
            addKeys(name === null ? null : [name], 'read', property);
          }
        },
        CallExpression(node) {
          const callee = node.callee;
          if (callee.type !== 'MemberExpression' || unwrap(callee.object)?.type !== 'Identifier' ||
            unwrap(callee.object).name !== 'Object' || !node.arguments[0] || !isWindow(node.arguments[0])) return;
          const method = memberKey(callee);
          if (method === 'assign') for (const source of node.arguments.slice(1)) addObjectKeys(source, source);
          if (method === 'defineProperty') addKeys(keyNames(node.arguments[1], sourceCode), 'write', node);
          if (method === 'defineProperties') addObjectKeys(node.arguments[1], node);
        },
        'Program:exit'(program) {
          const globalScope = sourceCode.scopeManager.globalScope;
          for (const ref of globalScope.through) {
            if (ref.isValueReference === false || inTypeQuery(ref.identifier)) continue;
            if (ALIAS_KEYS.has(ref.identifier.name)) continue;
            add(ref.identifier.name, ref.isWrite() ? 'write' : 'read', ref.identifier);
          }
          for (const statement of program.body) {
            const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : null;
            if (declaration && declaration.type === 'FunctionDeclaration' && returnsWindow(declaration)) {
              add(declaration.id.name, 'accessor', declaration);
            }
            for (const declarator of declaration && declaration.type === 'VariableDeclaration' ? declaration.declarations : []) {
              if (declarator.id.type === 'Identifier' && isFunction(declarator.init) && returnsWindow(declarator.init)) {
                add(declarator.id.name, 'accessor', declarator);
              }
            }
          }
          if (program.sourceType !== 'script') return;
          for (const [name, variable] of globalScope.set) {
            const def = variable.defs.find((d) => d.type === 'FunctionName' || (d.type === 'Variable' && d.parent.kind === 'var'));
            if (def) add(name, 'write', def.name);
          }
        },
      };
    },
  };
  return { rules: { collect: rule } };
}

/**
 * Problems of the crossing records against the declarations, as sorted
 * strings. `side(file)` is 'classic', 'vue' or null (not checked).
 * `standard` holds the names the browser itself defines on `window`.
 *
 * - A Vue read MUST name a declared global; a Vue write MUST name a Vue or
 *   classic global (Vue may clear a flag that classic code sets).
 * - A classic global MUST have a classic publisher and a Vue reader.
 * - A Vue global MUST have a Vue publisher and a reader in classic code or
 *   in a Vue file other than its publishers, such as a component-installed opener.
 * - A vendor global MUST have a Vue reader.
 */
export function crossingProblems({ records, classic, vue, vendor, standard, side }) {
  const uses = { classic: { read: new Map(), write: new Map() }, vue: { read: new Map(), write: new Map() } };
  const problems = [];
  for (const record of records) {
    const world = side(record.file);
    if (!world || record.access === 'accessor') continue;
    if (record.access === 'unresolved') {
      if (world === 'vue') problems.push(`${record.file}:${record.line} Vue window key that the check cannot resolve`);
      continue;
    }
    if (standard.has(record.name)) continue;
    const byName = uses[world][record.access];
    if (!byName.has(record.name)) byName.set(record.name, []);
    byName.get(record.name).push(record);
  }
  const at = (list) => `${list[0].file}:${list[0].line}`;
  for (const [name, list] of uses.vue.read) {
    if (!classic.has(name) && !vue.has(name) && !vendor.has(name)) {
      problems.push(`${at(list)} Vue reads window.${name}, which env.d.ts does not declare`);
    }
  }
  for (const [name, list] of uses.vue.write) {
    if (!vue.has(name) && !classic.has(name)) {
      problems.push(`${at(list)} Vue publishes window.${name}, which ${VUE_DECLARATIONS} does not declare`);
    }
  }
  const twice = (name, a, b) => problems.push(`${name} is declared in both ${a} and ${b}`);
  for (const name of classic.keys()) {
    if (vue.has(name)) twice(name, CLASSIC_DECLARATIONS, VUE_DECLARATIONS);
    if (vendor.has(name)) twice(name, CLASSIC_DECLARATIONS, VENDOR_DECLARATIONS);
    if (!uses.vue.read.has(name)) problems.push(`${CLASSIC_DECLARATIONS}.${name} has no Vue reader`);
    if (!uses.classic.write.has(name)) problems.push(`${CLASSIC_DECLARATIONS}.${name} has no classic publisher`);
  }
  for (const name of vue.keys()) {
    if (vendor.has(name)) twice(name, VUE_DECLARATIONS, VENDOR_DECLARATIONS);
    const publishers = new Set((uses.vue.write.get(name) ?? []).map((record) => record.file));
    if (publishers.size === 0) problems.push(`${VUE_DECLARATIONS}.${name} has no Vue publisher`);
    const vueReaders = (uses.vue.read.get(name) ?? []).filter((record) => !publishers.has(record.file));
    if (!uses.classic.read.has(name) && vueReaders.length === 0) problems.push(`${VUE_DECLARATIONS}.${name} has no reader`);
  }
  for (const name of vendor.keys()) {
    if (!uses.vue.read.has(name)) problems.push(`${VENDOR_DECLARATIONS}.${name} has no Vue reader`);
  }
  return problems.sort();
}
