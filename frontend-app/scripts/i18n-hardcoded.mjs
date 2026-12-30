/**
 * Finds user-facing text that does not come from the message catalog.
 *
 *   node scripts/i18n-hardcoded.mjs                     report findings against the baseline
 *   node scripts/i18n-hardcoded.mjs --write-baseline    lower baseline counts to the current counts
 *   node scripts/i18n-hardcoded.mjs --list <file>       print the findings of one file
 *
 * The baseline (`src/i18n/untranslated-baseline.json`) records how many
 * findings each not-yet-migrated file still has. It only shrinks: a file
 * whose count goes up, or a file that is not in it, fails
 * `src/i18n/hardcoded-strings.test.ts`. `--write-baseline` refuses to raise a
 * count unless `--accept-new` is given, which is only for a change to these
 * rules.
 *
 * A deliberate literal (a sample value, a technical term) is exempted at the
 * site: `translate="no"` on the element, or an `i18n-exempt: <reason>`
 * comment on the same or the previous line.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse as parseSfc } from 'vue/compiler-sfc'

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(appRoot, '..')
export const BASELINE_PATH = join(appRoot, 'src/i18n/untranslated-baseline.json')

const LETTER = /\p{L}/u
const TOKEN = /^[a-z0-9_.:/#?=&%@+*[\]-]+$/
const KEY_PATH = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9_]+)+$/
const CLASS_LIST = /^[a-z0-9]+[-_][a-z0-9_-]*( [a-z0-9]+[-_][a-z0-9_-]*)+$/
const EXEMPT_TEXT = new Set(['PRKS'])
const SKIP_TAGS = new Set(['code', 'kbd', 'samp', 'pre', 'script', 'style', 'svg', 'math'])
/** HTML-string elements whose text is code, not copy. Their attributes still count. */
const CODE_TEXT_TAGS = new Set(['code', 'kbd', 'samp', 'pre', 'script', 'style'])

/** Attributes and component props whose value a person reads. */
const USER_ATTRIBUTES = new Set([
  'alt',
  'title',
  'placeholder',
  'label',
  'aria-label',
  'aria-description',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
  'heading',
  'message',
  'description',
  'hint',
  'help',
  'caption',
  'subtitle',
  'empty-text',
  'confirm-label',
  'cancel-label',
  'legend',
  'summary',
  'tooltip',
  'busy-label',
  'sub',
  'action-label',
])
const USER_PROPERTIES = new Set([
  'textContent',
  'innerText',
  'title',
  'placeholder',
  'alt',
  'ariaLabel',
  'label',
  'innerHTML',
  'outerHTML',
])
const USER_OBJECT_KEYS = new Set([
  'label',
  'title',
  'message',
  'heading',
  'description',
  'placeholder',
  'ariaLabel',
  'hint',
  'help',
  'text',
  'emptyText',
  'confirmLabel',
  'cancelLabel',
  'subtitle',
  'tooltip',
  'caption',
  'legend',
  'summary',
  'detail',
  'busyLabel',
  'actionLabel',
])
const DIALOG_CALL = /^(alert|confirm|prompt|prks\w*(Alert|Confirm|Prompt|Announce)\w*)$/
const MARKUP = /<\/?[a-z][a-z0-9-]*[\s>/]/i
/** Input types whose `value` is the button caption. */
const INPUT_CAPTION_TYPES = new Set(['submit', 'button', 'reset'])
/** HTML attributes whose value a person reads or hears. */
const HTML_USER_ATTRIBUTES = new Set([
  'alt',
  'title',
  'placeholder',
  'label',
  'aria-label',
  'aria-description',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
])

function kebab(name) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
}

function isUserText(text, { prose }) {
  const value = text.replace(/\0/g, ' ').replace(/\s+/g, ' ').trim()
  if (!value || !LETTER.test(value) || EXEMPT_TEXT.has(value)) return false
  if (!prose && (TOKEN.test(value) || KEY_PATH.test(value) || CLASS_LIST.test(value))) return false
  if (/^&[a-z]+;$/.test(value)) return false
  return true
}

/**
 * The text a person would see or hear in an HTML string, with `\0` where an
 * expression goes: text between tags and user-facing attribute values. Quoted
 * values may hold `>`; comments and CODE_TEXT_TAGS text are skipped; a tag
 * name may be an expression.
 */
function htmlTextPieces(html) {
  const pieces = []
  let text = ''
  let i = 0
  const codeOpen = []
  const space = (c) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f'
  while (i < html.length) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4)
      i = end < 0 ? html.length : end + 3
      text += ' '
      continue
    }
    if (html[i] !== '<' || !/[a-z/\0]/i.test(html[i + 1] ?? '')) {
      if (!codeOpen.length) text += html[i]
      i += 1
      continue
    }
    text += '\0'
    i += 1
    const nameStart = i
    if (html[i] === '/') i += 1
    while (i < html.length && !space(html[i]) && html[i] !== '>' && html[i] !== '/') i += 1
    const tag = html.slice(nameStart, i).toLowerCase()
    const attributes = new Map()
    while (i < html.length && html[i] !== '>') {
      if (space(html[i]) || html[i] === '/') {
        i += 1
        continue
      }
      // An expression that starts an attribute may hold whole attributes; one inside a name makes it unknown.
      if (html[i] === '\0') {
        i += 1
        continue
      }
      let name = ''
      while (i < html.length && !space(html[i]) && !'/>='.includes(html[i])) name += html[i++]
      const known = name !== '' && !name.includes('\0')
      while (space(html[i] ?? '')) i += 1
      if (html[i] !== '=') continue
      i += 1
      while (space(html[i] ?? '')) i += 1
      let value = ''
      const quote = html[i]
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, i + 1)
        value = html.slice(i + 1, end < 0 ? html.length : end)
        i = end < 0 ? html.length : end + 1
      } else {
        while (i < html.length && !space(html[i]) && html[i] !== '>') value += html[i++]
      }
      if (!known) continue
      attributes.set(name.toLowerCase(), value)
      if (HTML_USER_ATTRIBUTES.has(name.toLowerCase())) pieces.push(...value.split('\0'))
    }
    if (tag === 'input' && INPUT_CAPTION_TYPES.has((attributes.get('type') ?? '').toLowerCase()) && attributes.has('value')) {
      pieces.push(...attributes.get('value').split('\0'))
    }
    if (tag.startsWith('/')) {
      const open = codeOpen.lastIndexOf(tag.slice(1))
      if (open >= 0) codeOpen.length = open
    } else if (CODE_TEXT_TAGS.has(tag) && html[i - 1] !== '/') {
      codeOpen.push(tag)
    }
    i += 1
  }
  for (const chunk of text.split('\0')) pieces.push(chunk)
  return pieces
}

function exemptAt(sourceText, line) {
  const lines = sourceText.split('\n')
  return /i18n-exempt/.test(lines[line] ?? '') || /i18n-exempt/.test(lines[line - 1] ?? '')
}

/** String pieces an expression yields directly (literals, templates, conditionals, concatenation). */
function literalPieces(node, out = []) {
  if (!node) return out
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ node, text: node.text })
  else if (ts.isTemplateExpression(node)) {
    out.push({ node, text: [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('\0') })
  } else if (ts.isConditionalExpression(node)) {
    literalPieces(node.whenTrue, out)
    literalPieces(node.whenFalse, out)
  } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
    literalPieces(node.left, out)
    literalPieces(node.right, out)
  } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) literalPieces(node.expression, out)
  return out
}

function calleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return ''
}

/** Findings in TypeScript or classic JavaScript source; `lineOffset` places an SFC script block. */
export function scanScript(text, { fileName = 'x.ts', lineOffset = 0, fullText = text } = {}) {
  const kind = fileName.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind)
  const findings = []
  /** `html`: true for an HTML sink, false for a text sink, null where the output type is unknown. */
  function report(node, pieceText, html) {
    const markup = html ?? MARKUP.test(pieceText)
    emit(node, markup ? htmlTextPieces(pieceText) : pieceText.split('\0'), markup)
  }
  /** Reports text already taken out of its markup. */
  function emit(node, pieces, prose) {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + lineOffset
    const found = pieces.filter((piece) => isUserText(piece, { prose }))
    if (!found.length || exemptAt(fullText, line)) return
    for (const piece of found) findings.push({ line: line + 1, text: piece.replace(/\s+/g, ' ').trim() })
  }
  /* A concatenation that builds markup is one HTML string: a tag may open in one literal and close in the next. */
  function reportGroup(pieces, html) {
    if (!pieces.length) return
    if (!(html ?? pieces.some((piece) => MARKUP.test(piece.text)))) {
      for (const piece of pieces) report(piece.node, piece.text, html)
      return
    }
    for (const text of htmlTextPieces(pieces.map((piece) => piece.text).join('\0'))) {
      const at = pieces.find((piece) => piece.text.includes(text.split('\0')[0])) ?? pieces[0]
      emit(at.node, text.split('\0'), true)
    }
  }
  function visit(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      const name = node.left.name.text
      if (USER_PROPERTIES.has(name)) {
        const html = name === 'innerHTML' || name === 'outerHTML'
        reportGroup(literalPieces(node.right), html)
      }
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      const [first, second] = node.arguments
      if (name === 'setAttribute' && first && ts.isStringLiteral(first) && USER_ATTRIBUTES.has(first.text)) {
        for (const piece of literalPieces(second)) report(piece.node, piece.text, false)
      } else if (name === 'insertAdjacentHTML') {
        reportGroup(literalPieces(second), true)
      } else if (name === 'createTextNode') {
        for (const arg of node.arguments) for (const piece of literalPieces(arg)) report(piece.node, piece.text, false)
      } else if (DIALOG_CALL.test(name)) {
        for (const arg of node.arguments) for (const piece of literalPieces(arg)) report(piece.node, piece.text, false)
      }
    } else if (ts.isReturnStatement(node) && node.expression) {
      reportGroup(literalPieces(node.expression), null)
    } else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      // Option fields are text wherever their object is built. Markup fields: `messageHtml` and the HTML map of `prksTHtml`.
      const key = node.name.text
      const htmlMap = ts.isCallExpression(node.parent.parent) && calleeName(node.parent.parent.expression) === 'prksTHtml' && node.parent.parent.arguments[1] === node.parent
      if (key === 'messageHtml' || htmlMap || USER_OBJECT_KEYS.has(key)) {
        reportGroup(literalPieces(node.initializer), key === 'messageHtml' || htmlMap)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return findings
}

/** String literals inside one template expression, outside `t()` arguments. */
function expressionLiterals(exp) {
  const source = ts.createSourceFile('e.ts', `(${exp})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const out = []
  function visit(node) {
    if (ts.isCallExpression(node) && /^\$?t$/.test(calleeName(node.expression))) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text)
    else if (ts.isTemplateExpression(node)) out.push([node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('\0'))
    // Comparison operands are values, not text: `status === 'Open'`.
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)) return
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

/** Findings in a template AST (Vue SFC template or a plain HTML page). */
function scanTemplateAst(root, fullText, lineOffset = 0) {
  const findings = []
  function add(loc, text, prose) {
    const line = loc.start.line - 1 + lineOffset
    const found = text.split('\0').filter((piece) => isUserText(piece, { prose }))
    if (!found.length || exemptAt(fullText, line)) return
    for (const piece of found) findings.push({ line: line + 1, text: piece.replace(/\s+/g, ' ').trim() })
  }
  function visit(node, skipped) {
    if (node.type === 1) {
      const skip =
        skipped ||
        SKIP_TAGS.has(node.tag) ||
        node.props.some((p) => p.type === 6 && p.name === 'translate' && p.value?.content === 'no')
      // `data-i18n` hosts keep their English text as the pre-script fallback; the runtime replaces it.
      const translatedText = node.props.some((p) => p.type === 6 && p.name === 'data-i18n')
      const translatedAttrs = new Set(
        (node.props.find((p) => p.type === 6 && p.name === 'data-i18n-attr')?.value?.content ?? '')
          .split(';')
          .map((entry) => entry.split(':')[0].trim()),
      )
      if (!skip) {
        for (const prop of node.props) {
          if (prop.type === 6 && translatedAttrs.has(prop.name)) continue
          if (prop.type === 6 && USER_ATTRIBUTES.has(kebab(prop.name)) && prop.value) add(prop.loc, prop.value.content, true)
          if (prop.type === 7 && prop.name === 'bind' && prop.arg?.type === 4 && prop.arg.isStatic && USER_ATTRIBUTES.has(kebab(prop.arg.content)) && prop.exp?.type === 4) {
            for (const text of expressionLiterals(prop.exp.content)) add(prop.loc, text, false)
          }
        }
      }
      for (const child of node.children) visit(child, skip || (translatedText && child.type === 2))
    } else if (node.type === 2) {
      if (!skipped) add(node.loc, node.content, true)
    } else if (node.type === 5) {
      if (!skipped && node.content?.type === 4) for (const text of expressionLiterals(node.content.content)) add(node.loc, text, false)
    } else if (node.children) {
      for (const child of node.children) visit(child, skipped)
    }
  }
  visit(root, false)
  return findings
}

export function scanVue(text, fileName = 'x.vue') {
  const { descriptor } = parseSfc(text, { filename: fileName })
  const findings = []
  if (descriptor.template?.ast) findings.push(...scanTemplateAst(descriptor.template.ast, text))
  for (const block of [descriptor.script, descriptor.scriptSetup]) {
    if (!block) continue
    findings.push(...scanScript(block.content, { fileName: 'x.ts', lineOffset: block.loc.start.line - 1, fullText: text }))
  }
  return findings
}

/** A page's `<title>` and `<body>`; the body is parsed as a Vue template, which reads plain HTML. */
export function scanHtml(text) {
  const findings = []
  const title = /<title([^>]*)>([^<]*)<\/title>/.exec(text)
  if (title && !title[1].includes('data-i18n') && isUserText(title[2], { prose: true })) {
    findings.push({ line: text.slice(0, title.index).split('\n').length, text: title[2].trim() })
  }
  const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(text)
  const inner = body ? body[1] : text
  const start = body ? body.index + body[0].indexOf('>') + 1 : 0
  const lineOffset = text.slice(0, start).split('\n').length - 1
  const { descriptor } = parseSfc(`<template>${inner}</template>`, { filename: 'page.vue' })
  if (descriptor.template?.ast) findings.push(...scanTemplateAst(descriptor.template.ast, text, lineOffset))
  return findings
}

export function scanFile(path, text) {
  if (path.endsWith('.vue')) return scanVue(text, path)
  if (path.endsWith('.html')) return scanHtml(text)
  return scanScript(text, { fileName: path })
}

function walk(dir, accept, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, accept, out)
    else if (accept(path)) out.push(path)
  }
  return out
}

/** `frontend/js` files that the `frontend-app` build writes; their TypeScript sources are scanned instead. */
function generatedClassicScripts(root) {
  const names = new Set()
  for (const file of readdirSync(join(root, 'frontend-app/scripts'))) {
    if (!/^build-.*\.mjs$/.test(file)) continue
    const text = readFileSync(join(root, 'frontend-app/scripts', file), 'utf8')
    for (const m of text.matchAll(/fileName: '([^']+\.js)'/g)) names.add(`frontend/js/${m[1]}`)
  }
  return names
}

/** The files the check covers, repository-relative. */
export function scannedFiles(root = repoRoot) {
  const rel = (p) => relative(root, p).split('\\').join('/')
  const generated = generatedClassicScripts(root)
  const app = walk(join(root, 'frontend-app/src'), (p) => {
    const r = rel(p)
    return (
      /\.(ts|vue)$/.test(r) &&
      !/\.(test|stories|fixtures|d)\.ts$/.test(r) &&
      !r.includes('/test-support/') &&
      !r.startsWith('frontend-app/src/i18n/') &&
      !r.startsWith('frontend-app/src/api/generated/')
    )
  })
  const classic = walk(join(root, 'frontend/js'), (p) => p.endsWith('.js') && !generated.has(rel(p)))
  const pages = ['frontend/index.html', 'frontend/setup.html'].map((p) => join(root, p)).filter(existsSync)
  return [...app, ...classic, ...pages].map(rel).sort((a, b) => (a < b ? -1 : 1))
}

/** `{ file: count }` for every scanned file with findings. */
export function currentCounts(root = repoRoot) {
  const counts = {}
  for (const file of scannedFiles(root)) {
    const n = scanFile(file, readFileSync(join(root, file), 'utf8')).length
    if (n) counts[file] = n
  }
  return counts
}

export function readBaseline(path = BASELINE_PATH) {
  if (!existsSync(path)) return {}
  return JSON.parse(readFileSync(path, 'utf8')).files ?? {}
}

/** Lines describing every file whose count differs from the baseline. */
export function compareWithBaseline(counts, baseline) {
  const problems = []
  for (const [file, n] of Object.entries(counts)) {
    const allowed = baseline[file] ?? 0
    if (n > allowed) {
      problems.push(
        `${file}: ${n} hard-coded user-facing strings, baseline ${allowed}. Use t() from src/i18n (classic: prksI18n.t). ` +
          'List them with `node scripts/i18n-hardcoded.mjs --list ' + file + '`.',
      )
    }
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    const n = counts[file] ?? 0
    if (n < allowed) problems.push(`${file}: ${n} findings, baseline ${allowed}. Lower the baseline: \`npm run i18n:baseline\`.`)
  }
  return problems
}

export function renderBaseline(counts) {
  const files = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))
  const total = Object.values(files).reduce((a, b) => a + b, 0)
  return JSON.stringify({ comment: 'Not yet internationalized. Counts only shrink.', total, files }, null, 2) + '\n'
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  if (args[0] === '--list') {
    const file = args[1]
    for (const f of scanFile(file, readFileSync(join(repoRoot, file), 'utf8'))) console.log(`${file}:${f.line}: ${f.text}`)
    process.exit(0)
  }
  const counts = currentCounts()
  const baseline = readBaseline()
  if (args.includes('--write-baseline')) {
    const raised = Object.entries(counts).filter(([file, n]) => n > (baseline[file] ?? 0))
    if (raised.length && !args.includes('--accept-new')) {
      console.error(raised.map(([file, n]) => `${file}: ${n} > ${baseline[file] ?? 0}`).join('\n'))
      console.error('The baseline only shrinks. Translate these strings instead.')
      process.exit(1)
    }
    writeFileSync(BASELINE_PATH, renderBaseline(counts))
    process.exit(0)
  }
  const problems = compareWithBaseline(counts, baseline)
  if (problems.length) {
    console.error(problems.join('\n'))
    process.exit(1)
  }
}
