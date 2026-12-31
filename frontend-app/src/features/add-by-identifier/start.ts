/** What the next opening of New File starts with. */
export interface NewFileStart {
  identifier?: string
  onPaper?: boolean
  files?: readonly File[]
  /** The Folder the files were dropped on. */
  folderId?: string
}

let next: NewFileStart | null = null

export function startNewFileWith(identifier: string): void {
  next = { identifier }
}

export function startNewFileOnPaper(): void {
  next = { onPaper: true }
}

export function startNewFileWithFiles(files: readonly File[], folderId: string): void {
  next = { files, folderId }
}

export function takeStart(): NewFileStart | null {
  const start = next
  next = null
  return start
}
