import { Language, defineLanguageFacet, ensureSyntaxTree, languageDataProp, syntaxTree } from '@codemirror/language'
import type { EditorState, Extension, Range } from '@codemirror/state'
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view'
import { GFM, parser as commonmark, type MarkdownConfig } from '@lezer/markdown'
import type { NoteFormat } from './types'

/** `[[…]]` names a record. Without this, Markdown reads its inner brackets as a link of its own. */
const wikiLink: MarkdownConfig = {
  defineNodes: ['WikiLink'],
  parseInline: [{
    name: 'WikiLink',
    before: 'Link',
    parse(cx, next, pos) {
      if (next !== 91 || cx.char(pos + 1) !== 91) return -1
      const end = /^\[\[[^\]\n]+\]\]/.exec(cx.slice(pos, cx.end))
      return end ? cx.addElement(cx.elt('WikiLink', pos, pos + end[0].length)) : -1
    },
  }],
}

const data = defineLanguageFacet()
// `lang-markdown` would add parsers for HTML, CSS and JavaScript.
const noteLanguage = new Language(data, commonmark.configure([
  GFM, wikiLink,
  { props: [languageDataProp.add((type) => (type.isTop ? data : undefined))] },
]), [], 'markdown')

/** How long a question about the syntax may wait for the parser, in milliseconds. */
const PATIENCE = 200

type Node = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>

/** The nodes around a place, the innermost one first. `side` -1 looks at the letter before it, 1 at the one after. */
function* around(state: EditorState, at: number, side: -1 | 0 | 1): Generator<Node> {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, at + 1), PATIENCE) ?? syntaxTree(state)
  for (let node: Node | null = tree.resolveInner(at, side); node; node = node.parent) yield node
}

/** Text in brackets is a link only with an address or a name of one behind it. Footnotes look like links too. */
function isLink(node: Node, state: EditorState): boolean {
  if (node.name === 'Autolink') return true
  return node.name === 'Link' &&
    (!!node.getChild('URL') || !!node.getChild('LinkLabel') || state.sliceDoc(node.from, node.from + 2) === '[^')
}

export function isHeadingAt(state: EditorState, at: number): boolean {
  for (const node of around(state, at, 1)) if (/^ATXHeading\d$/.test(node.name)) return true
  return false
}

export function codeSpanAt(state: EditorState, at: number): Node | null {
  for (const node of around(state, at, 0)) if (node.name === 'InlineCode' && node.from < at && at < node.to) return node
  return null
}

/** The code block that holds the letter before the place. */
export function codeBlockAt(state: EditorState, at: number): Node | null {
  for (const node of around(state, at, -1)) if (/^(?:FencedCode|CodeBlock)$/.test(node.name)) return node
  return null
}

export function isLinkAt(state: EditorState, at: number): boolean {
  for (const node of around(state, at, 1)) if (isLink(node, state) || node.name === 'URL') return true
  return false
}

const FORMATS: Readonly<Record<string, NoteFormat>> = {
  StrongEmphasis: 'bold', Emphasis: 'italic', Blockquote: 'quote', InlineCode: 'code', FencedCode: 'code', CodeBlock: 'code',
  Image: 'image', BulletList: 'unordered-list', OrderedList: 'ordered-list',
}

/** The format of the letter before the place. */
export function formatsAt(state: EditorState, at: number): ReadonlySet<NoteFormat> {
  const found = new Set<NoteFormat>()
  for (const node of around(state, at, -1)) {
    const format = /^(?:ATX|Setext)Heading\d$/.test(node.name) ? 'heading' : isLink(node, state) ? 'link' : FORMATS[node.name]
    // Only the innermost list counts.
    if (format && !(format.endsWith('-list') && (found.has('unordered-list') || found.has('ordered-list')))) found.add(format)
  }
  return found
}

const LOOKS: Readonly<Record<string, string>> = {
  StrongEmphasis: 'cm-strong', Emphasis: 'cm-em', Strikethrough: 'cm-strikethrough', Blockquote: 'cm-quote',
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
