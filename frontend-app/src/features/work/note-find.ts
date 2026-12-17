interface Position { line: number; ch: number }

/** Only the active Work's EasyMDE session supplies this handle. */
export interface NoteEditor {
  isPreviewActive(): boolean
  togglePreview(): void
  codemirror: {
    getValue(): string
    getScrollInfo(): { top: number; left: number; clientHeight: number }
    posFromIndex(offset: number): Position
    charCoords(position: Position, mode: 'local'): { top: number; bottom: number }
    markText(from: Position, to: Position, options: { className: string }): { clear(): void }
    scrollTo(left: number | null, top: number): void
    scrollIntoView(position: Position, margin: number): void
    setCursor(position: Position): void
    focus(): void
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
