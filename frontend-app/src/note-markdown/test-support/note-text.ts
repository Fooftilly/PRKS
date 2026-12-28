/** The part of the notes editor that the commands use. */
export function noteText(text: string, from = 0, to = from) {
  const lines = text.split('\n')
  return {
    lineCount: () => lines.length,
    getLine: (line: number) => lines[line],
    replaceRange: (put: string, a: { line: number; ch: number }, b: { line: number; ch: number }) => {
      lines[a.line] = lines[a.line]!.slice(0, a.ch) + put + lines[a.line]!.slice(b.ch)
    },
    operation: (change: () => void) => change(),
    getCursor: (end: 'from' | 'to') => ({ line: end === 'from' ? from : to, ch: 0 }),
    text: () => lines.join('\n'),
  }
}
