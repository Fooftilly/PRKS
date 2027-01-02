import { syntaxTree } from '@codemirror/language'
import { StateEffect, type EditorState, type Extension, type Line, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { longFormulasOf, type SyntaxNode } from './syntax'
import type { NoteEditorOptions } from './types'

/** Shows a piece of Markdown as the preview does. */
export type ShowPiece = Pick<NoteEditorOptions, 'previewHtml' | 'showPreview'>
export interface Span { readonly from: number; readonly to: number }

const DEEPEST = 6
const refresh = StateEffect.define<null>()
const released = StateEffect.define<null>()

/** Draws links and pictures again, when what they name is known now. */
export function refreshLive(view: EditorView): void {
  view.dispatch({ effects: refresh.of(null) })
}

class Piece extends WidgetType {
  constructor(readonly html: string, readonly isFormula: boolean, readonly show: ShowPiece['showPreview']) {
    super()
  }

  override eq(other: Piece): boolean {
    return other.html === this.html && other.isFormula === this.isFormula
  }

  /** A link and a picture have an action of their own. A formula takes the caret, but not from its scroll bar. */
  override ignoreEvent(event: Event): boolean {
    if (!this.isFormula) return true
    const { target } = event
    return event instanceof MouseEvent && target instanceof HTMLElement && target.clientHeight > 0 && event.offsetY > target.clientHeight
  }

  override toDOM(view: EditorView): HTMLElement {
    const place = document.createElement('span')
    place.className = 'note-live__piece'
    this.show(place, this.html)
    const paragraph = place.firstElementChild
    if (paragraph?.tagName === 'P' && !paragraph.nextElementSibling) place.replaceChildren(...paragraph.childNodes)
    // Tab leaves the editor.
    for (const stop of place.querySelectorAll<HTMLElement>('a, button, [tabindex]')) stop.tabIndex = -1
    const measure = () => view.requestMeasure()
    place.addEventListener('load', measure, true)
    new MutationObserver(measure).observe(place, { childList: true, subtree: true })
    return place
  }
}

class Sign extends WidgetType {
  constructor(readonly className: string, readonly text = '') {
    super()
  }

  override eq(other: Sign): boolean {
    return other.className === this.className && other.text === this.text
  }

  override toDOM(): HTMLElement {
    const sign = document.createElement('span')
    sign.className = this.className
    sign.textContent = this.text
    return sign
  }

  override ignoreEvent(): boolean {
    return false
  }
}

const TASK = /^\[[ xX]\]/

class TaskBox extends WidgetType {
  constructor(readonly done: boolean, readonly locked: boolean, readonly label: string, readonly number: string) {
    super()
  }

  override eq(other: TaskBox): boolean {
    return other.done === this.done && other.locked === this.locked && other.label === this.label && other.number === this.number
  }

  override toDOM(view: EditorView): HTMLElement {
    const place = document.createElement('span')
    place.className = 'note-live__mark note-live__task'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'note-task__box'
    box.checked = this.done
    box.disabled = this.locked
    box.tabIndex = -1
    box.setAttribute('aria-label', this.label)
    box.addEventListener('change', () => {
      box.checked = this.done
      const line = view.state.doc.lineAt(view.posAtDOM(place))
      const at = line.text.indexOf('[')
      if (view.state.readOnly || !TASK.test(line.text.slice(at))) return
      view.dispatch({
        changes: { from: line.from + at + 1, to: line.from + at + 2, insert: this.done ? ' ' : 'x' }, userEvent: 'input.task',
      })
    })
    place.append(this.number, box)
    return place
  }
}

const HIDDEN = Decoration.replace({})
const MARK = Decoration.mark({ class: 'note-live__mark' })
/** A mark with the indent before it, in the room that the item has. */
const WRITTEN = Decoration.mark({ class: 'note-live__mark note-live__mark--written' })
const DONE = Decoration.mark({ class: 'note-task__text--done' })
const BULLETS = ['•', '◦', '▪'].map((sign) => Decoration.replace({ widget: new Sign('note-live__mark', sign) }))
const RULE = Decoration.replace({ widget: new Sign('note-live__rule') })
const PIECES = new Set(['Formula', 'Link', 'Autolink', 'URL', 'WikiLink', 'Image'])
const SPANS: Readonly<Record<string, string>> = {
  Emphasis: 'EmphasisMark', StrongEmphasis: 'EmphasisMark', Strikethrough: 'StrikethroughMark', InlineCode: 'CodeMark', MarkedText: 'MarkedMark',
}

class Drawing {
  private readonly ranges: Range<Decoration>[] = []
  private readonly lines = new Map<number, Set<string>>()
  private readonly formulas: readonly Span[]

  constructor(
    private readonly state: EditorState, private readonly touched: readonly Span[],
    private readonly htmlOf: (markdown: string) => string, private readonly show: ShowPiece['showPreview'],
  ) {
    this.formulas = longFormulasOf(state)
  }

  private isTouched(from: number, to: number): boolean {
    return this.touched.some((span) => span.from <= to && span.to >= from)
  }

  private isLineTouched({ from, to }: Line): boolean {
    return this.isTouched(from, to)
  }

  private hide(from: number, to: number): void {
    if (from < to) this.ranges.push(HIDDEN.range(from, to))
  }

  private look(line: Line, className: string): void {
    const names = this.lines.get(line.from)
    if (names) names.add(className)
    else this.lines.set(line.from, new Set([className]))
  }

  private eachLine(node: Span, within: Span, draw: (line: Line) => void): void {
    const { doc } = this.state
    for (let at = Math.max(node.from, within.from); ;) {
      const line = doc.lineAt(at)
      draw(line)
      at = line.to + 1
      if (at > Math.min(node.to, within.to)) return
    }
  }

  /** The end of the mark with the space behind it. */
  private pastSpace(at: number, line: Line): number {
    return at < line.to && /\s/.test(line.text[at - line.from]!) ? at + 1 : at
  }

  /** False: nothing inside of the node needs a look. */
  draw(node: SyntaxNode, within: Span): boolean {
    const { name, from, to } = node
    const { doc } = this.state
    const formula = this.formulas.find((each) => from >= each.from && from < each.to)
    if (formula) return to > formula.to
    const line = doc.lineAt(from)
    if (PIECES.has(name)) return this.drawPiece(node, line)
    if (SPANS[name]) {
      if (!this.isTouched(from, to)) for (const mark of node.getChildren(SPANS[name])) this.hide(mark.from, mark.to)
    } else if (/^ATXHeading\d$/.test(name)) {
      this.look(line, `note-live__heading-${name.at(-1)}`)
      const [open, close] = node.getChildren('HeaderMark')
      if (!this.isLineTouched(line)) {
        this.hide(open!.from, this.pastSpace(open!.to, line))
        if (close) this.hide(close.from, close.to)
      }
    } else if (/^SetextHeading\d$/.test(name)) {
      const mark = node.getChild('HeaderMark')!
      this.eachLine({ from, to: doc.lineAt(mark.from).from - 1 }, within, (each) => this.look(each, `note-live__heading-${name.at(-1)}`))
      if (this.isTouched(from, to)) this.look(doc.lineAt(mark.from), 'note-live__underline')
      else this.hide(mark.from, mark.to)
    } else if (name === 'LinkReference') return false
    else if (name === 'QuoteMark') {
      if (!this.isLineTouched(line)) this.hide(from, this.pastSpace(to, line))
    } else if (name === 'Blockquote') {
      this.eachLine(node, within, (each) => this.look(each, 'note-live__quote'))
    } else if (name === 'ListItem') this.drawItem(node, line, within)
    else if (name === 'FencedCode' || name === 'CodeBlock') {
      const indent = from - line.from
      this.eachLine(node, within, (each) => {
        this.look(each, 'note-live__code')
        // The rest of the indent belongs to the code.
        const around = this.indents.get(each.from)
        if (around) this.indents.set(each.from, { ...around, to: Math.min(around.to, each.from + indent) })
      })
      if (name === 'FencedCode' && !this.isTouched(from, to)) {
        for (const fence of node.getChildren('CodeMark')) this.hide(fence.from, doc.lineAt(fence.from).to)
      }
      return this.drawQuoteMarks(node, within)
    } else if (name === 'HorizontalRule') {
      if (!this.isLineTouched(line)) this.ranges.push(RULE.range(from, to))
    } else if (name === 'Escape') {
      if (!this.isTouched(from, to)) this.hide(from, from + 1)
    } else if (name === 'Table' || name === 'HTMLBlock') return this.drawQuoteMarks(node, within)
    return true
  }

  private drawQuoteMarks(node: SyntaxNode, within: Span): false {
    for (const mark of node.getChildren('QuoteMark')) if (mark.from >= within.from && mark.from < within.to) this.draw(mark, within)
    return false
  }

  /** Where the text of the line starts behind the marks of the quotes around the item. */
  private pastQuotes(item: SyntaxNode, line: Line): number {
    let quotes = 0
    for (let at: SyntaxNode | null = item; at; at = at.parent) if (at.name === 'Blockquote') quotes += 1
    return line.from + new RegExp(`^(?:[ \\t]*>[ \\t]?){0,${quotes}}`).exec(line.text)![0].length
  }

  private drawPiece(node: SyntaxNode, line: Line): boolean {
    const { name, from, to } = node
    // A link by reference needs the rest of the note.
    if ((name === 'Link' || name === 'Image') && !node.getChild('URL')) return true
    if (to > line.to || this.isTouched(from, to)) return false
    const widget = new Piece(this.htmlOf(this.state.sliceDoc(from, to)), name === 'Formula', this.show)
    this.ranges.push(Decoration.replace({ widget }).range(from, to))
    return false
  }

  private drawItem(node: SyntaxNode, line: Line, within: Span): void {
    let depth = 0
    for (let at: SyntaxNode | null = node; at; at = at.parent) if (at.name === 'ListItem') depth += 1
    this.eachLine(node, within, (each) => {
      // The innermost item comes last and names the depth.
      const names = this.lines.get(each.from)
      if (names) for (const old of names) if (old.startsWith('note-live__item-')) names.delete(old)
      this.look(each, `note-live__item-${Math.min(depth, DEEPEST)}`)
      if (each.from !== line.from) this.hideIndent(each, this.pastQuotes(node, each))
    })
    const mark = node.getChild('ListMark')
    if (!mark || mark.from < within.from) return
    const marker = node.getChild('Task')?.getChild('TaskMarker')
    const isNumbered = node.parent?.name === 'OrderedList'
    const words = this.pastSpace(marker?.to ?? mark.to, line)
    if (marker) this.look(line, 'note-live__todo')
    if (marker && isNumbered) this.look(line, 'note-live__todo--numbered')
    // An item around this one took the line for its text.
    this.indents.delete(line.from)
    const first = this.pastQuotes(node, line)
    const start = /^\s*$/.test(this.state.sliceDoc(first, mark.from)) ? first : mark.from
    if (marker && /x/i.test(this.state.sliceDoc(marker.from, marker.to)) && words < line.to) this.ranges.push(DONE.range(words, line.to))
    // The place before the words belongs to them.
    if (this.isTouched(start, words - 1)) {
      this.ranges.push(WRITTEN.range(start, words))
      return
    }
    this.hide(start, mark.from)
    if (marker) {
      const label = this.state.sliceDoc(words, line.to)
      const box = new TaskBox(/x/i.test(this.state.sliceDoc(marker.from, marker.to)), this.state.readOnly, label, isNumbered ? this.state.sliceDoc(mark.from, marker.from) : '')
      this.ranges.push(Decoration.replace({ widget: box }).range(mark.from, words))
    } else if (!isNumbered) this.ranges.push(BULLETS[Math.min(depth, BULLETS.length) - 1]!.range(mark.from, words))
    else this.ranges.push(MARK.range(mark.from, words))
  }

  private hideIndent(line: Line, from: number): void {
    const indent = /^\s*/.exec(line.text.slice(from - line.from))![0].length
    if (indent) this.indents.set(line.from, { from, to: from + indent })
  }

  /** By the start of the line. */
  private readonly indents = new Map<number, Span>()

  finish(): DecorationSet {
    const { doc } = this.state
    for (const { from, to } of this.indents.values()) {
      if (from >= to) continue
      if (this.isTouched(from, to - 1)) this.ranges.push(WRITTEN.range(from, to))
      else this.hide(from, to)
    }
    for (const [from, names] of this.lines) this.ranges.push(Decoration.line({ class: [...names].join(' ') }).range(doc.lineAt(from).from))
    return Decoration.set(this.ranges, true)
  }
}

/**
 * Shows the note formatted while it is written. The marks of a piece stand there only while the caret is at it, or
 * while one of the `shown` places is.
 */
export function liveText(show: ShowPiece, shown: (state: EditorState) => readonly Span[]): Extension {
  const plugin = ViewPlugin.fromClass(class {
    decorations: DecorationSet
    private touched: readonly Span[]
    /** The text must not move under the pointer. */
    private held = false
    private late = false
    /** What each piece of Markdown shows, until a name can have changed. */
    private readonly pieces = new Map<string, string>()

    constructor(private readonly view: EditorView) {
      this.touched = this.places()
      this.decorations = this.drawn()
      view.dom.ownerDocument.addEventListener('mouseup', this.release)
      view.dom.ownerDocument.addEventListener('dragend', this.release)
    }

    hold(): void {
      this.held = true
    }

    readonly release = () => {
      if (!this.held) return
      this.held = false
      // The editor takes the last place of the pointer first.
      setTimeout(() => { if (this.view.dom.isConnected) this.view.dispatch({ effects: released.of(null) }) })
    }

    destroy(): void {
      this.view.dom.ownerDocument.removeEventListener('mouseup', this.release)
      this.view.dom.ownerDocument.removeEventListener('dragend', this.release)
    }

    private places(): readonly Span[] {
      const { state, hasFocus } = this.view
      const ends = state.selection.main
      const caret = hasFocus ? [{ from: ends.anchor, to: ends.anchor }, { from: ends.head, to: ends.head }] : []
      return [...caret, ...shown(state)]
    }

    private readonly htmlOf = (markdown: string): string => {
      const html = this.pieces.get(markdown) ?? show.previewHtml(markdown)
      this.pieces.set(markdown, html)
      return html
    }

    private drawn(): DecorationSet {
      const drawing = new Drawing(this.view.state, this.touched, this.htmlOf, show.showPreview)
      for (const within of this.view.visibleRanges) {
        syntaxTree(this.view.state).iterate({ ...within, enter: ({ node }) => drawing.draw(node, within) })
      }
      return drawing.finish()
    }

    update(update: ViewUpdate): void {
      if (update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refresh)))) this.pieces.clear()
      // An input method loses its word when the text around it is drawn again.
      if (this.view.composing) {
        this.decorations = this.decorations.map(update.changes)
        this.late = true
        return
      }
      if (this.held) {
        this.touched = this.touched.map(({ from, to }) => ({ from: update.changes.mapPos(from), to: update.changes.mapPos(to) }))
      } else this.touched = this.places()
      const late = this.late
      this.late = false
      if (late || update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged ||
        update.transactions.some((transaction) => transaction.effects.length > 0) ||
        syntaxTree(update.startState) !== syntaxTree(update.state)) this.decorations = this.drawn()
    }
  }, {
    decorations: (drawn) => drawn.decorations,
    eventHandlers: {
      mousedown(event) { if (event.button === 0) this.hold() },
    },
  })
  return [plugin, EditorView.editorAttributes.of({ class: 'note-live' })]
}
