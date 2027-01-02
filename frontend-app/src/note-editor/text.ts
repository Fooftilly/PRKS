import { history, isolateHistory, redo, undo } from '@codemirror/commands'
import {
  ChangeSet, Compartment, EditorSelection, EditorState, StateEffect, StateField, Transaction, type Extension,
} from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { liveText, refreshLive, type ShowPiece, type Span } from './live'
import { codeBlockAt, codeSpanAt, formatsAt, isHeadingAt, isLinkAt, marksOf } from './syntax'
import type {
  CodeBlock, LineWidget, Mark, MarkedFormat, NoteFormat, NoteText, NoteTextEvent, Position, TopLine,
} from './types'

/** An element that its owner fills and keeps. */
class Held extends WidgetType {
  constructor(readonly element: HTMLElement) {
    super()
  }
  override eq(other: Held): boolean {
    return other.element === this.element
  }
  toDOM(): HTMLElement {
    return this.element
  }
  override ignoreEvent(): boolean {
    return true
  }
}

interface Added { id: number; from: number; to: number; look: Decoration }
const addMark = StateEffect.define<Added>({
  map: (added, changes) => ({ ...added, from: changes.mapPos(added.from), to: changes.mapPos(added.to) }),
})
/** One mark, or all of them. */
const dropMark = StateEffect.define<number | null>()

const markField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    let next = marks.map(transaction.changes)
    for (const effect of transaction.effects) {
      if (effect.is(addMark)) next = next.update({ add: [effect.value.look.range(effect.value.from, effect.value.to)] })
      if (effect.is(dropMark)) next = next.update({ filter: (_from, _to, { spec }) => effect.value !== null && spec.markId !== effect.value })
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field),
})

/** A found place is shown with its marks, as it can stand in them. */
function markedPlaces(state: EditorState): Span[] {
  const places: Span[] = []
  for (const at = state.field(markField).iter(); at.value; at.next()) if (at.from < at.to) places.push({ from: at.from, to: at.to })
  return places
}

const MEASURES = 3

interface Draft { state: EditorState; changes: ChangeSet; reveal: boolean }

/** The one place that knows CodeMirror: the rest of PRKS reads and changes a note by line and place. */
export class EditorText implements NoteText {
  private view!: EditorView
  private draft: Draft | null = null
  private generation = 0
  private nextMark = 1
  private readonly readOnly = new Compartment()
  private locked = false
  private covered = false
  private readonly direction = new Compartment()
  private readonly live = new Compartment()
  private way: 'ltr' | 'rtl' = 'ltr'
  private readonly heard: Record<NoteTextEvent, Set<() => void>> = {
    change: new Set(), focus: new Set(), cursorActivity: new Set(),
  }

  private readonly past = new Compartment()
  /** What Undo can change: the places of the changes that were made here. */
  private own: { from: number; to: number }[] = []

  readonly extensions: Extension = [
    markField,
    this.past.of(history()),
    this.readOnly.of([]),
    this.direction.of([]),
    this.live.of([]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        this.generation += 1
        for (const transaction of update.transactions) this.keepOwn(transaction)
        this.tell('change')
      }
      if (update.docChanged || update.selectionSet) this.tell('cursorActivity')
    }),
    EditorView.domEventHandlers({ focus: () => { this.tell('focus') } }),
  ]

  private keepOwn(transaction: Transaction): void {
    const { changes } = transaction
    const here = transaction.annotation(Transaction.addToHistory) !== false
    let places = this.own.map(({ from, to }) => ({ from: changes.mapPos(from, -1), to: changes.mapPos(to, 1) }))
    changes.iterChangedRanges((_fromA, _toA, from, to) => {
      if (here) places.push({ from, to })
      // Foreign words inside of the own ones are not own.
      else if (from < to) places = places.flatMap((place) => from >= place.to || to <= place.from ? [place] : [
        ...(place.from < from ? [{ from: place.from, to: from }] : []), ...(to < place.to ? [{ from: to, to: place.to }] : []),
      ])
    })
    places.sort((a, b) => a.from - b.from)
    this.own = []
    for (const place of places) {
      const last = this.own.at(-1)
      if (last && place.from <= last.to) last.to = Math.max(last.to, place.to)
      else this.own.push(place)
    }
  }

  private forgetPast(): void {
    this.view.dispatch({ effects: this.past.reconfigure([]) })
    this.view.dispatch({ effects: this.past.reconfigure(history()) })
    this.own = []
  }

  attach(view: EditorView): void {
    this.view = view
  }

  private tell(event: NoteTextEvent): void {
    for (const heard of [...this.heard[event]]) heard()
  }

  private get state(): EditorState {
    return this.draft?.state ?? this.view.state
  }

  private offset({ line, ch }: Position): number {
    const { doc } = this.state
    if (line < 0) return 0
    if (line >= doc.lines) return doc.length
    const { from, to } = doc.line(line + 1)
    return Math.min(from + Math.max(0, ch), to)
  }

  private place(offset: number): Position {
    const { number, from } = this.state.doc.lineAt(offset)
    return { line: number - 1, ch: offset - from }
  }

  private change(from: number, to: number, text: string, origin: string, caret?: number): void {
    const changes = this.state.changes({ from, to, insert: this.state.toText(text) })
    const selection = caret === undefined ? this.state.selection.map(changes, 1) : EditorSelection.single(caret)
    if (this.draft) {
      this.draft = {
        state: this.draft.state.update({ changes, selection }).state,
        changes: this.draft.changes.compose(changes),
        reveal: this.draft.reveal || caret !== undefined,
      }
    } else {
      this.view.dispatch({
        changes, selection, userEvent: `input.${origin}`, annotations: isolateHistory.of('full'), scrollIntoView: caret !== undefined,
      })
    }
  }

  getValue(): string {
    return this.state.doc.toString()
  }

  setValue(text: string): void {
    // A place in the old text means nothing in the new one.
    this.view.dispatch({ effects: dropMark.of(null) })
    this.change(0, this.state.doc.length, text, 'set', 0)
    this.view.scrollDOM.scrollTop = 0
  }

  getLine(line: number): string {
    return line >= 0 && line < this.state.doc.lines ? this.state.doc.line(line + 1).text : ''
  }

  lineCount(): number {
    return this.state.doc.lines
  }

  lastLine(): number {
    return this.state.doc.lines - 1
  }

  getRange(from: Position, to: Position): string {
    return this.state.sliceDoc(this.offset(from), this.offset(to))
  }

  posFromIndex(offset: number): Position {
    return this.place(Math.max(0, Math.min(offset, this.state.doc.length)))
  }

  indexFromPos(position: Position): number {
    return this.offset(position)
  }

  getCursor(which?: 'from' | 'to'): Position {
    return this.place(this.state.selection.main[which ?? 'head'])
  }

  setCursor(position: Position): void {
    this.setSelection(position, position)
  }

  setSelection(anchor: Position, head: Position): void {
    const selection = EditorSelection.single(this.offset(anchor), this.offset(head))
    if (this.draft) this.draft = { ...this.draft, state: this.draft.state.update({ selection }).state, reveal: true }
    else this.view.dispatch({ selection, scrollIntoView: true })
  }

  getSelection(): string {
    const { from, to } = this.state.selection.main
    return this.state.sliceDoc(from, to)
  }

  replaceSelection(text: string, origin = 'replace'): void {
    const { from, to } = this.state.selection.main
    this.change(from, to, text, origin, from + this.state.toText(text).length)
  }

  replaceRange(text: string, from: Position, to: Position = from, origin = 'replace'): void {
    this.change(this.offset(from), this.offset(to), text, origin)
  }

  operation(change: () => void): void {
    if (this.draft) {
      change()
      return
    }
    const { state } = this.view
    this.draft = { state, changes: ChangeSet.empty(state.doc.length), reveal: false }
    let done: Draft
    try {
      change()
    } finally {
      done = this.draft
      this.draft = null
    }
    const { selection } = done.state
    if (done.changes.empty && selection.eq(state.selection)) return
    this.view.dispatch({
      changes: done.changes, selection, userEvent: 'input.replace', annotations: isolateHistory.of('full'), scrollIntoView: done.reveal,
    })
  }

  applyForeign(changes: readonly { from: number; to: number; text: string }[]): void {
    // Undo would put words back into text that is no longer there.
    const lost = changes.some(({ from, to }) => from < to &&
      this.own.some((place) => place.from < place.to ? from < place.to && to > place.from : from <= place.from && place.from <= to))
    if (lost) this.forgetPast()
    const top = this.topLine()
    const change = this.state.changes(changes.map(({ from, to, text }) => ({ from, to, insert: this.state.toText(text) })))
    const start = change.mapPos(this.offset({ line: top.line, ch: 0 }), 1)
    this.view.dispatch({ changes: change, annotations: Transaction.addToHistory.of(false) })
    this.showTopLine({ line: this.place(start).line, fraction: top.fraction })
  }

  undo(): void {
    undo(this.view)
  }

  redo(): void {
    redo(this.view)
  }

  changeGeneration(): number {
    return this.generation
  }

  isReadOnly(): boolean {
    return this.locked
  }

  setReadOnly(on: boolean): void {
    this.locked = on
    this.lockKeys()
  }

  /** A preview covers the text: what is typed must not change it unseen. Tools and the preview itself still can. */
  setCovered(on: boolean): void {
    this.covered = on
    this.lockKeys()
  }

  /** Shows the text formatted, with `show` for its links and pictures, or as it is written. */
  setLive(show: ShowPiece | null): void {
    this.view.dispatch({ effects: this.live.reconfigure(show ? liveText(show, markedPlaces) : []) })
  }

  refreshNames(): void {
    refreshLive(this.view)
  }

  private lockKeys(): void {
    this.view.dispatch({
      effects: this.readOnly.reconfigure([EditorState.readOnly.of(this.locked || this.covered), EditorView.editable.of(!this.locked)]),
    })
  }

  getDirection(): 'ltr' | 'rtl' {
    return this.way
  }

  setDirection(direction: 'ltr' | 'rtl'): void {
    this.way = direction
    this.view.dispatch({ effects: this.direction.reconfigure(EditorView.contentAttributes.of({ dir: direction })) })
  }

  isHeading(line: number): boolean {
    const found = this.getLine(line).search(/\S/)
    return found >= 0 && isHeadingAt(this.state, this.offset({ line, ch: found }))
  }

  inCodeSpan(position: Position): boolean {
    return codeSpanAt(this.state, this.offset(position)) !== null
  }

  codeBlockAt(line: number): CodeBlock | null {
    const block = codeBlockAt(this.state, this.offset({ line, ch: Infinity }))
    return block && {
      first: this.place(block.from).line,
      last: this.place(block.to).line,
      fences: block.name === 'FencedCode' ? block.getChildren('CodeMark').map((fence) => this.place(fence.from)) : [],
    }
  }

  marksOf(format: MarkedFormat, from: Position, to?: Position): { from: number; to: number }[] {
    return marksOf(this.state, format, this.offset(from), to && this.offset(to))
  }

  inLink(position: Position): boolean {
    return isLinkAt(this.state, this.offset(position))
  }

  formatsAt(position: Position): ReadonlySet<NoteFormat> {
    return formatsAt(this.state, this.offset(position))
  }

  private put(from: number, to: number, look: (markId: number) => Decoration): Mark<{ from: number; to: number }> {
    const id = this.nextMark++
    this.view.dispatch({ effects: addMark.of({ id, from, to, look: look(id) }) })
    return {
      find: () => {
        for (const at = this.view.state.field(markField).iter(); at.value; at.next()) {
          if (at.value.spec.markId === id) return { from: at.from, to: at.to }
        }
        return undefined
      },
      clear: () => this.view.dispatch({ effects: dropMark.of(id) }),
    }
  }

  markText(from: Position, to: Position, { className = '' } = {}): Mark<{ from: Position; to: Position }> {
    const mark = this.put(this.offset(from), this.offset(to), (markId) => Decoration.mark({ class: className, markId }))
    return {
      clear: mark.clear,
      find: () => {
        const found = mark.find()
        return found && { from: this.place(found.from), to: this.place(found.to) }
      },
    }
  }

  setBookmark(at: Position, widget: HTMLElement): Mark<Position> {
    const offset = this.offset(at)
    const mark = this.put(offset, offset, (markId) => Decoration.widget({ widget: new Held(widget), side: -1, markId }))
    return {
      clear: mark.clear,
      find: () => {
        const found = mark.find()
        return found && this.place(found.from)
      },
    }
  }

  addLineWidget(line: number, node: HTMLElement): LineWidget {
    const end = this.offset({ line, ch: Infinity })
    const mark = this.put(end, end, (markId) => Decoration.widget({ widget: new Held(node), block: true, side: 1, markId }))
    return { clear: mark.clear, changed: () => this.view.requestMeasure() }
  }

  /** CodeMirror reads the layout in the next frame. This reads it now. */
  private settle(): void {
    this.view.requestMeasure()
    this.view.coordsAtPos(this.view.state.selection.main.head)
  }

  private lineBlock(line: number): { top: number; height: number } {
    const { top, height } = this.view.lineBlockAt(this.offset({ line, ch: 0 }))
    const { scrollDOM } = this.view
    return { top: this.view.documentTop - scrollDOM.getBoundingClientRect().top + scrollDOM.scrollTop + top, height }
  }

  getScrollInfo(): { top: number; clientHeight: number } {
    this.settle()
    const { scrollTop, clientHeight } = this.view.scrollDOM
    return { top: scrollTop, clientHeight }
  }

  private scrollToPlace(offset: number, y: 'nearest' | 'center', yMargin: number): void {
    this.view.dispatch({ effects: EditorView.scrollIntoView(offset, { y, yMargin }) })
    this.settle()
  }

  reveal(position?: Position | null, margin = 5): void {
    const { top, bottom } = this.view.coordsAtPos(this.view.state.selection.main.head) ?? { top: 0, bottom: 0 }
    // A margin larger than the room around the line would push the line out.
    const room = Math.max(0, (this.view.scrollDOM.clientHeight - (bottom - top)) / 2)
    this.scrollToPlace(position ? this.offset(position) : this.view.state.selection.main.head, 'nearest', Math.min(margin, room))
  }

  center(position: Position): void {
    this.scrollToPlace(this.offset(position), 'center', 0)
  }

  caretInView(): boolean {
    this.settle()
    const caret = this.view.coordsAtPos(this.view.state.selection.main.head)
    const box = this.view.scrollDOM.getBoundingClientRect()
    return !!caret && caret.top >= box.top && caret.bottom <= box.bottom
  }

  topLine(): TopLine {
    this.settle()
    const { scrollDOM } = this.view
    // A line with less than a pixel in view is not the top one: a browser rounds the place.
    const block = this.view.lineBlockAtHeight(scrollDOM.getBoundingClientRect().top - this.view.documentTop + 1)
    const { line } = this.place(block.from)
    const { top, height } = this.lineBlock(line)
    return { line, fraction: height > 0 ? Math.max(0, scrollDOM.scrollTop - top) / height : 0 }
  }

  showTopLine({ line, fraction }: TopLine): void {
    this.settle()
    // Lines outside the view have a guessed height until they come into it.
    for (let pass = 0; pass < MEASURES; pass += 1) {
      const { top, height } = this.lineBlock(line)
      // A browser rounds the place down, which would show the line above.
      const target = Math.ceil(top + fraction * height)
      if (pass > 0 && this.view.scrollDOM.scrollTop === target) break
      this.view.scrollDOM.scrollTop = target
      this.settle()
    }
  }

  focus(): void {
    this.view.focus()
  }

  hasFocus(): boolean {
    return this.view.hasFocus
  }

  on(event: NoteTextEvent, heard: () => void): void {
    this.heard[event].add(heard)
  }

  off(event: NoteTextEvent, heard: () => void): void {
    this.heard[event].delete(heard)
  }
}
