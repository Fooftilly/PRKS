export interface Position { line: number; ch: number }

export interface Mark<Place> {
  /** Where the mark stands now. Nothing once its text is gone. */
  find(): Place | undefined
  clear(): void
}

export interface LineWidget {
  clear(): void
  /** Its size changed. */
  changed(): void
}

/** The line at the top of the view, and the part of its height that stands above the view. */
export interface TopLine { line: number; fraction: number }

export type NoteTextEvent = 'change' | 'focus' | 'cursorActivity'

/** What the text around the caret is, by the names of the tools. */
export type NoteFormat = 'bold' | 'italic' | 'heading' | 'quote' | 'code' | 'link' | 'image' | 'unordered-list' | 'ordered-list'

export type MarkedFormat = 'bold' | 'italic' | 'code' | 'link' | 'image'

/** `fences`: where the opening and the closing fence begin. None in a block that is indented. */
export interface CodeBlock {
  readonly first: number
  readonly last: number
  readonly fences: readonly Position[]
}

/** The text of a note in its editor, by line and place in the line. Places count UTF-16 units. */
export interface NoteText {
  getValue(): string
  /** Undo takes it back. The caret goes to the start. */
  setValue(text: string): void
  getLine(line: number): string
  lineCount(): number
  lastLine(): number
  getRange(from: Position, to: Position): string
  posFromIndex(offset: number): Position
  indexFromPos(position: Position): number

  getCursor(which?: 'from' | 'to'): Position
  setCursor(position: Position): void
  setSelection(anchor: Position, head: Position): void
  getSelection(): string
  replaceSelection(text: string, origin?: string): void
  /** One step for Undo. A caret at the place goes behind the new text. */
  replaceRange(text: string, from: Position, to?: Position, origin?: string): void
  /** Makes one step for Undo of all changes in `change`, which reads the text as it is after each of them. */
  operation(change: () => void): void
  /** Takes over what another window wrote. The line at the top stays there. Undo here does not take it back, and ends where that text replaced what was written here. The offsets count in the text before. */
  applyForeign(changes: readonly { from: number; to: number; text: string }[]): void
  undo(): void
  redo(): void
  /** Another number after each change. */
  changeGeneration(): number

  isReadOnly(): boolean
  setReadOnly(on: boolean): void
  getDirection(): 'ltr' | 'rtl'
  setDirection(direction: 'ltr' | 'rtl'): void

  isHeading(line: number): boolean
  inCodeSpan(position: Position): boolean
  /** The code block that holds the line. */
  codeBlockAt(line: number): CodeBlock | null
  /** Where the marks of a format stand: of the text around `from`, or of all such text between two places. */
  marksOf(format: MarkedFormat, from: Position, to?: Position): readonly { from: number; to: number }[]
  inLink(position: Position): boolean
  formatsAt(position: Position): ReadonlySet<NoteFormat>

  markText(from: Position, to: Position, options?: { className?: string }): Mark<{ from: Position; to: Position }>
  setBookmark(at: Position, widget: HTMLElement): Mark<Position>
  addLineWidget(line: number, node: HTMLElement): LineWidget

  getScrollInfo(): { top: number; clientHeight: number }
  /** Scrolls as far as the view needs. Without a place: to the caret. */
  reveal(position?: Position | null, margin?: number): void
  center(position: Position): void
  caretInView(): boolean
  topLine(): TopLine
  showTopLine(top: TopLine): void

  focus(): void
  hasFocus(): boolean
  on(event: NoteTextEvent, heard: () => void): void
  off(event: NoteTextEvent, heard: () => void): void
}

/** One record of the list that opens after `[[`. */
export interface NoteSuggestion {
  name: string
  icon: string
  /** What tells it from a record with the same name. */
  detail(): string
  /** Settles when `detail` can say more. */
  later?: Promise<unknown>
  /** Puts the link into the text. */
  pick(range: { from: Position; to: Position }): void
}

export interface NoteSuggestions {
  from: Position
  to: Position
  list: NoteSuggestion[]
}

/** Live shows the note formatted while it is written, Source with all marks. */
export type NoteMode = 'live' | 'source' | 'preview'

export type BuiltInTool = 'bold' | 'italic' | 'heading' | 'quote' | 'unordered-list' | 'ordered-list' | 'link' | 'image'
  | NoteMode | 'side-by-side' | 'fullscreen'

export interface NoteTool {
  name: string
  className?: string
  icon: string
  title: string
  /** It works in the preview too. */
  always?: boolean
  action?: (editor: NoteEditor) => void
}

export interface NoteEditorOptions {
  /** The editor takes its place and its text. */
  field: HTMLTextAreaElement
  label: string
  tools: readonly (BuiltInTool | NoteTool)[]
  keys?: Readonly<Record<string, (editor: NoteEditor) => void>>
  /** The safe HTML of a note. */
  previewHtml(text: string): string
  /** Fills a preview with the HTML of a note. */
  showPreview(preview: HTMLElement, text: string): void
  suggest?(text: NoteText): NoteSuggestions | null
}

/** The editor of one note: its text, its tools, its preview and its counts. */
export interface NoteEditor {
  readonly codemirror: NoteText
  /** The element that holds the text and the preview over it. */
  readonly element: HTMLElement
  readonly toolbar: HTMLElement
  /** Its shortcuts, without the keys that every text field has. */
  readonly keys: readonly string[]
  value(): string
  value(text: string): void
  previewHtml(text: string): string
  mode(): NoteMode
  setMode(mode: NoteMode): void
  /** Draws the names of links again. */
  refreshNames(): void
  isPreviewActive(): boolean
  togglePreview(): void
  isSideBySideActive(): boolean
  toggleSideBySide(): void
  isFullscreenActive(): boolean
  toggleFullScreen(): void
  changeHeading(step: 1 | -1): void
  destroy(): void
}
