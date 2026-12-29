import type { SourceKind } from '../create-forms/new-file/save'

/** What the next opening of New File starts with. */
export interface NewFileStart {
  kind: Extract<SourceKind, 'reference' | 'paper'>
  identifier: string
}

let next: NewFileStart | null = null

export function startNewFileWith(identifier: string): void {
  next = { kind: 'reference', identifier }
}

export function startNewFileOnPaper(): void {
  next = { kind: 'paper', identifier: '' }
}

export function takeStart(): NewFileStart | null {
  const start = next
  next = null
  return start
}
