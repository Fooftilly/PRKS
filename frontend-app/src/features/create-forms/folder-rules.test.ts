import { describe, expect, it } from 'vitest'
import {
  folderTitleConflicts,
  folderTitleNormKey,
  untitledFolderTitle,
} from './folder-rules'

describe('folder title rules', () => {
  it('names an untitled folder with the first free default title of its parent', () => {
    const folders = [
      { title: 'untitled folder', parent_id: '' },
      { title: 'Untitled Folder 3', parent_id: '' },
      { title: 'Untitled Folder 2', parent_id: 'parent-1' },
    ]
    expect(untitledFolderTitle(folders, '')).toBe('Untitled Folder 2')
    expect(untitledFolderTitle([...folders, { title: 'Untitled Folder 2' }], '')).toBe('Untitled Folder 4')
    expect(untitledFolderTitle(folders, 'parent-1')).toBe('Untitled Folder')
  })

  it('matches titles within one parent only', () => {
    const folders = [
      { title: 'Notes', parent_id: '' },
      { title: 'Notes', parent_id: 'parent-1' },
    ]
    expect(folderTitleConflicts(' notes ', folders, '')).toBe(true)
    expect(folderTitleConflicts('Notes', folders, 'parent-1')).toBe(true)
    expect(folderTitleConflicts('Notes', folders, 'other')).toBe(false)
    expect(folderTitleConflicts('', folders, '')).toBe(false)
    expect(folderTitleConflicts('', [{ title: 'Untitled Folder', parent_id: '' }], '')).toBe(false)
    expect(folderTitleNormKey('  A  ')).toBe('a')
  })
})
