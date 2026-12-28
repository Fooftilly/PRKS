interface Position { line: number; ch: number }

/** Only the active Work's EasyMDE session supplies this handle. */
export interface NoteEditor {
  isPreviewActive(): boolean
  togglePreview(): void
  codemirror: {
    getValue(): string
    getCursor(): Position
    getTokenAt(position: Position, precise: boolean): { type: string | null }
    getScrollInfo(): { top: number; left: number; clientHeight: number }
    posFromIndex(offset: number): Position
    charCoords(position: Position, mode: 'local'): { top: number; bottom: number }
    markText(from: Position, to: Position, options: { className: string }): { clear(): void }
    scrollTo(left: number | null, top: number): void
    scrollIntoView(position: Position, margin: number): void
    setCursor(position: Position): void
    focus(): void
    replaceRange(text: string, from: Position, to: Position): void
    indexFromPos(position: Position): number
    addLineWidget(line: number, node: HTMLElement, options?: object): { clear(): void; changed(): void }
    refresh(): void
    on(event: 'change', callback: () => void): void
    off(event: 'change', callback: () => void): void
  }
}

/** Literal, non-overlapping matches in CodeMirror's UTF-16 offsets. */
export function noteMatches(text: string, query: string): number[] {
  if (!query) return []
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(escaped, 'giu')
  const offsets: number[] = []
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) offsets.push(match.index)
  return offsets
}

/** The same hash headings EasyMDE inserts. Let the editor distinguish
 * Markdown from fenced samples, including fences above the viewport. */
export function noteHeadings(text: string, cm: NoteEditor['codemirror']) {
  const rows: { line: number; level: number; title: string }[] = []
  for (const [line, source] of text.split('\n').entries()) {
    const match = /^( {0,3})(#{1,6})[ \t]+(.+)/.exec(source)
    if (!match) continue
    const token = cm.getTokenAt({ line, ch: match[1].length + 1 }, true)
    if (!token.type?.split(' ').includes('header')) continue
    const raw = match[3].replace(/[ \t]*\[\[pdf:page=\d+(?:\|[^\]]*)?\]\]/g, '').trimEnd()
    const title = raw.replace(/(?:^|[ \t])#+$/, '').trim()
    if (title) rows.push({ line, level: match[2].length, title })
  }
  return rows
}
