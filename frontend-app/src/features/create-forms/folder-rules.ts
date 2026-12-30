export interface FolderTitleRow {
  id?: string
  title?: string | null
  parent_id?: string | null
  color?: string
  symbol?: string
}

export function folderTitleNormKey(value: string): string {
  return (value || '').trim().toLowerCase()
}

export function folderParentNormKey(parentId: string): string {
  return String(parentId || '').trim()
}

/** The title a blank field gets: "Untitled Folder", or the first "Untitled Folder 2", "… 3" that is free there. */
export function untitledFolderTitle(folders: readonly FolderTitleRow[], parentId: string): string {
  const base = 'Untitled Folder' // i18n-exempt: the stored default title
  let title = base
  for (let next = 2; folderTitleConflicts(title, folders, parentId); next += 1) title = `${base} ${next}`
  return title
}

export function folderTitleConflicts(
  raw: string,
  folders: readonly FolderTitleRow[],
  parentId: string,
): boolean {
  const key = folderTitleNormKey(raw)
  const parentKey = folderParentNormKey(parentId)
  return folders.some(
    (folder) =>
      folderTitleNormKey(String(folder.title || '')) === key &&
      folderParentNormKey(String(folder.parent_id || '')) === parentKey,
  )
}
