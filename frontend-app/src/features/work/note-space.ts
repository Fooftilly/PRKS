interface Position { line: number; ch: number }

/** What a link needs in front of it at the cursor: a space after a word. */
export function spaceBefore(cm: { getCursor(): Position; getRange(from: Position, to: Position): string }): string {
  const { line, ch } = cm.getCursor()
  const before = ch && cm.getRange({ line, ch: ch - 1 }, { line, ch })
  return before && !/[\s([{„“"'«‘]/u.test(before) ? ' ' : ''
}
