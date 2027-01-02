import { Language, defineLanguageFacet, ensureSyntaxTree, languageDataProp, syntaxTree } from '@codemirror/language'
import type { EditorState, Extension, Range, Text } from '@codemirror/state'
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view'
import { GFM, parser as commonmark, type MarkdownConfig } from '@lezer/markdown'
import { INLINE_FORMULA, LONG_FORMULA, MARKED_WORDS } from '../note-markdown/formulas'
import type { MarkedFormat, NoteFormat } from './types'

/** For each text that is read: how far a closing bracket was looked for, and where the first one stands. */
const closings = new WeakMap<object, { from: number; at: number }>()

/** `[[…]]` names a record. Without this, Markdown reads its inner brackets as a link of its own. */
const wikiLink: MarkdownConfig = {
  defineNodes: ['WikiLink'],
  parseInline: [{
    name: 'WikiLink',
    before: 'Link',
    parse(cx, next, pos) {
      if (next !== 91 || cx.char(pos + 1) !== 91) return -1
      const from = pos + 2
      let closing = closings.get(cx)
      if (!closing || from < closing.from || from > closing.at) {
        let at = from
        while (at < cx.end && cx.char(at) !== 93) at += 1
        closings.set(cx, closing = { from, at })
      }
      const { at } = closing
      if (at === from || cx.char(at) !== 93 || cx.char(at + 1) !== 93 || cx.slice(from, at).includes('\n')) return -1
      return cx.addElement(cx.elt('WikiLink', pos, at + 2))
    },
  }],
}

const FORMULA = new RegExp(`^(?:\\$\\$[^$\\n]+\\$\\$|${INLINE_FORMULA})`)
const LONGEST_MARKED = 2000
const MARKED = new RegExp(`^${MARKED_WORDS}`)

/** What the preview of a note knows beside GFM. */
const noteMarks: MarkdownConfig = {
  defineNodes: ['Formula', 'MarkedText', 'MarkedMark'],
  parseInline: [{
    name: 'Formula',
    before: 'Emphasis',
    parse(cx, next, pos) {
      const found = next === 36 && FORMULA.exec(cx.slice(pos, cx.end))
      return found ? cx.addElement(cx.elt('Formula', pos, pos + found[0].length)) : -1
    },
  }, {
    name: 'MarkedText',
    before: 'Emphasis',
    parse(cx, next, pos) {
      // A longer piece is no marked word, and a search to the end from each sign would take long.
      const found = next === 61 && MARKED.exec(cx.slice(pos, Math.min(cx.end, pos + LONGEST_MARKED + 1)))
      // The pattern needs the sign behind the piece.
      if (!found || found[0].length > LONGEST_MARKED) return -1
      const end = pos + found[0].length
      return cx.addElement(cx.elt('MarkedText', pos, end, [
        cx.elt('MarkedMark', pos, pos + 2), ...cx.parser.parseInline(found[1]!, pos + 2), cx.elt('MarkedMark', end - 2, end),
      ]))
    },
  }],
}

const data = defineLanguageFacet()
// `lang-markdown` would add parsers for HTML, CSS and JavaScript.
const noteLanguage = new Language(data, commonmark.configure([
  GFM, wikiLink, noteMarks,
  { props: [languageDataProp.add((type) => (type.isTop ? data : undefined))] },
]), [], 'markdown')

/** How long a question about the syntax may wait for the parser, in milliseconds. */
const PATIENCE = 200

export type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>

/** The nodes around a place, the innermost one first. `side` -1 looks at the letter before it, 1 at the one after. */
function* around(state: EditorState, at: number, side: -1 | 0 | 1): Generator<SyntaxNode> {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, at + 1), PATIENCE) ?? syntaxTree(state)
  for (let node: SyntaxNode | null = tree.resolveInner(at, side); node; node = node.parent) yield node
}

/** Text in brackets is a link only with an address or a name of one behind it. Footnotes look like links too. */
function isLink(node: SyntaxNode, state: EditorState): boolean {
  if (node.name === 'Autolink') return true
  return node.name === 'Link' &&
    (!!node.getChild('URL') || !!node.getChild('LinkLabel') || state.sliceDoc(node.from, node.from + 2) === '[^')
}

export function isHeadingAt(state: EditorState, at: number): boolean {
  for (const node of around(state, at, 1)) if (/^ATXHeading\d$/.test(node.name)) return true
  return false
}

export function codeSpanAt(state: EditorState, at: number): SyntaxNode | null {
  for (const node of around(state, at, 0)) if (node.name === 'InlineCode' && node.from < at && at < node.to) return node
  return null
}

/** The code block that holds the letter before the place. */
export function codeBlockAt(state: EditorState, at: number): SyntaxNode | null {
  for (const node of around(state, at, -1)) if (/^(?:FencedCode|CodeBlock)$/.test(node.name)) return node
  return null
}

export function isLinkAt(state: EditorState, at: number): boolean {
  for (const node of around(state, at, 1)) if (isLink(node, state) || node.name === 'URL') return true
  return false
}

const longFormulas = new WeakMap<Text, { tree: unknown; found: readonly { from: number; to: number }[] }>()

/**
 * The formulas over several lines, as the preview finds them. They are no nodes: the parser keeps what it has read of
 * the lines above, so a closing mark that is written later would not change them.
 */
export function longFormulasOf(state: EditorState): readonly { from: number; to: number }[] {
  const tree = syntaxTree(state)
  const known = longFormulas.get(state.doc)
  if (known?.tree === tree) return known.found
  const found: { from: number; to: number }[] = []
  const text = state.doc.toString()
  const formula = new RegExp(LONG_FORMULA, 'g')
  for (let match = formula.exec(text); match; match = formula.exec(text)) {
    const from = match.index
    const to = formula.lastIndex
    const inText = !/^(?:Escape|InlineCode|FencedCode|CodeInfo|CodeText|CodeBlock)$/.test(tree.resolveInner(from, 1).name)
    // An empty line ends a formula that stands between words.
    const isWhole = !/\n[ \t]*\n/.test(match[0]) ||
      (/^[\s>]*$/.test(text.slice(state.doc.lineAt(from).from, from)) && /^[ \t]*$/.test(text.slice(to, state.doc.lineAt(to).to)))
    if (!inText || !isWhole) formula.lastIndex = from + 1
    else if (match[0].includes('\n')) found.push({ from, to })
  }
  longFormulas.set(state.doc, { tree, found })
  return found
}

const FORMATS: Readonly<Record<string, NoteFormat>> = {
  StrongEmphasis: 'bold', Emphasis: 'italic', Blockquote: 'quote', InlineCode: 'code', FencedCode: 'code', CodeBlock: 'code',
  Image: 'image', BulletList: 'unordered-list', OrderedList: 'ordered-list',
}

/** The format of the letter before the place. */
export function formatsAt(state: EditorState, at: number): ReadonlySet<NoteFormat> {
  const found = new Set<NoteFormat>()
  for (const node of around(state, at, -1)) {
    const format = /^(?:ATX|Setext)Heading\d$/.test(node.name) ? 'heading' : formatOf(node, state)
    // Only the innermost list counts.
    if (format && !(format.endsWith('-list') && (found.has('unordered-list') || found.has('ordered-list')))) found.add(format)
  }
  return found
}

function formatOf(node: SyntaxNode, state: EditorState): NoteFormat | undefined {
  return isLink(node, state) ? 'link' : FORMATS[node.name]
}

/** The marks of the innermost such text around `from`, or of all such text between the places. */
export function marksOf(state: EditorState, format: MarkedFormat, from: number, to?: number): { from: number; to: number }[] {
  const found: SyntaxNode[] = []
  if (to === undefined) {
    for (const node of around(state, from, -1)) if (!found.length && formatOf(node, state) === format) found.push(node)
  } else {
    (ensureSyntaxTree(state, to, PATIENCE) ?? syntaxTree(state)).iterate({
      from, to, enter: ({ node }) => { if (node.from >= from && node.to <= to && formatOf(node, state) === format) found.push(node) },
    })
  }
  return found.flatMap((node) => {
    const marks = node.getChildren(MARKS[format])
    // The address of a link goes with the mark behind its words.
    return [marks[0], marks[1]].filter((mark) => !!mark).map((mark, second) =>
      ({ from: mark.from, to: second && MARKS[format] === 'LinkMark' ? node.to : mark.to }))
  }).sort((one, other) => one.from - other.from)
}

const MARKS: Readonly<Record<MarkedFormat, string>> = {
  bold: 'EmphasisMark', italic: 'EmphasisMark', code: 'CodeMark', link: 'LinkMark', image: 'LinkMark',
}

const LOOKS: Readonly<Record<string, string>> = {
  StrongEmphasis: 'cm-strong', Emphasis: 'cm-em', Strikethrough: 'cm-strikethrough', Blockquote: 'cm-quote', MarkedText: 'cm-marked',
  InlineCode: 'cm-comment', FencedCode: 'cm-comment', CodeBlock: 'cm-comment',
}
for (let level = 1; level <= 6; level += 1) {
  (LOOKS as Record<string, string>)[`ATXHeading${level}`] = `cm-header cm-header-${level}`
  if (level < 3) (LOOKS as Record<string, string>)[`SetextHeading${level}`] = `cm-header cm-header-${level}`
}
const marks = new Map<string, Decoration>()
function mark(className: string): Decoration {
  let found = marks.get(className)
  if (!found) marks.set(className, found = Decoration.mark({ class: className }))
  return found
}

function looks(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = []
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: ({ name, node }) => {
        const put = (className: string, start = node.from, end = node.to) => {
          if (end > start) ranges.push(mark(className).range(start, end))
        }
        if (name === 'Link' && node.getChild('URL')) {
          // The address in brackets behind the words of a link is not underlined.
          const words = node.getChildren('LinkMark')[1]!.to
          put('cm-link', node.from, words)
          put('cm-url', words)
        } else if (isLink(node, view.state) || name === 'WikiLink') put('cm-link')
        else if (name === 'URL') {
          if (!/^(?:Link|Autolink)$/.test(node.parent!.name)) put('cm-link')
        } else if (LOOKS[name]) put(LOOKS[name])
      },
    })
  }
  return Decoration.set(ranges, true)
}

const syntaxLooks = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) {
    this.decorations = looks(view)
  }
  update(update: ViewUpdate): void {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) {
      this.decorations = looks(update.view)
    }
  }
}, { decorations: (plugin) => plugin.decorations })

export const noteSyntax: Extension = [noteLanguage.extension, syntaxLooks]
