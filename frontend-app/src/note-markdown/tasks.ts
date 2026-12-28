/** The marks of a task: quote signs, list marks, then the box. */
const TASK = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)+\[([ xX])\](?=\s)/

export interface NoteLines {
  lineCount(): number
  getLine(line: number): string | undefined
  replaceRange(text: string, from: { line: number; ch: number }, to: { line: number; ch: number }, origin?: string): void
}

export function isTaskLine(line: string): boolean {
  return TASK.test(line)
}

/** Where the task is now: on its line, or on the only other line with the same text. */
function currentLine(note: NoteLines, line: number, shown: string): number {
  if (note.getLine(line) === shown) return line
  let found = -1
  for (let at = 0; at < note.lineCount(); at += 1) {
    if (note.getLine(at) !== shown) continue
    if (found >= 0) return -1
    found = at
  }
  return found
}

/** Changes the box of one task in the note. Returns its line, or -1 when that task is not there any more. */
export function toggleNoteTask(note: NoteLines, line: number, shown: string): number {
  const at = currentLine(note, line, shown)
  const marks = at < 0 ? null : TASK.exec(shown)
  if (!marks) return -1
  const ch = marks[0].length - 2
  note.replaceRange(marks[1] === ' ' ? 'x' : ' ', { line: at, ch }, { line: at, ch: ch + 1 })
  return at
}

export interface NoteSelection extends NoteLines {
  operation(change: () => void): void
  getCursor(end: 'from' | 'to'): { line: number; ch: number }
}

/** A selection that ends before the first letter of a line does not take that line. */
export function selectedLines(editor: NoteSelection): { from: number; to: number } {
  const from = editor.getCursor('from').line
  const end = editor.getCursor('to')
  return { from, to: end.ch === 0 && end.line > from ? end.line - 1 : end.line }
}

/** Makes the selected lines tasks, or plain list items again when all of them are tasks. */
export function toggleTaskList(editor: NoteSelection): void {
  const { from, to } = selectedLines(editor)
  const all = Array.from({ length: to - from + 1 }, (_, at) => from + at)
  const written = all.filter((line) => editor.getLine(line)?.trim())
  const lines = written.length ? written : [from]
  const remove = lines.every((line) => isTaskLine(editor.getLine(line) ?? ''))
  editor.operation(() => {
    for (const line of lines) {
      const text = editor.getLine(line) ?? ''
      const marks = TASK.exec(text)
      if (remove && marks) {
        const end = marks[0].length
        editor.replaceRange('', { line, ch: end - 3 }, { line, ch: end + 1 })
      } else if (!marks) {
        const start = /^[ \t>]*/.exec(text)![0].length
        const bullet = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(text.slice(start))?.[0].length ?? 0
        const at = { line, ch: start + bullet }
        editor.replaceRange(bullet ? '[ ] ' : '- [ ] ', at, at)
      }
    }
  })
}
