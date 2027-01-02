import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseAnimations } from '../../motion'
import FolderTree from './FolderTree.vue'
import { booksOf, shelfOf } from './shelf'
import type { FolderRow } from './types'

const row = (id: string, parent: string | null, status_counts: Record<string, number>, child_count = 0): FolderRow => ({
  id, title: id, parent_id: parent, child_count, status_counts,
  work_count: Object.values(status_counts).reduce((sum, count) => sum + count, 0),
})

afterEach(() => { chooseAnimations('system') })

describe('the shelf of a folder', () => {
  it('has one book for each of up to 12 files', () => {
    expect(booksOf({ 'Completed': 2, 'Not Started': 10 })).toEqual([2, 0, 0, 0, 10])
  })

  it('shows shares from 13 files on, with a book for each status that exists', () => {
    expect(booksOf({ 'Completed': 7, 'Planned': 6 })).toEqual([13, 0, 0, 11, 0])
    const LIBRARIES: Record<string, number>[] = [
      { 'Completed': 1, 'In Progress': 1, 'Paused': 1, 'Planned': 1, 'Not Started': 5000 },
      { 'Completed': 33, 'In Progress': 33, 'Paused': 33 },
      { 'Not Started': 13 },
    ]
    for (const counts of LIBRARIES) {
      const books = booksOf(counts)
      expect(books.reduce((sum, count) => sum + count, 0)).toBe(24)
      expect(books.filter(Boolean)).toHaveLength(Object.keys(counts).length)
    }
  })

  it('gives the numbers as text and keeps its form', () => {
    const shelf = shelfOf('F-1', { 'Completed': 2, 'In Progress': 2, 'Not Started': 4 })
    expect(shelf).toMatchObject({ files: 8, text: '2 completed, 2 in progress, 4 not started' })
    expect(shelfOf('F-1', { 'Completed': 2, 'In Progress': 2, 'Not Started': 4 })).toEqual(shelf)
    expect(shelfOf('F-1', {})).toBeNull()
  })
})

describe('shelves in the folder list', () => {
  const FOLDERS = [
    row('Area', null, {}, 1),
    row('Deep', 'Area', { Completed: 1 }, 1),
    row('Deeper', 'Deep', { Paused: 3 }),
    row('Empty', null, {}),
  ]
  const shelf = (tree: ReturnType<typeof mount>, id: string) => tree.find(`.prks-folder-tree__row[data-folder-id="${id}"] .prks-folder-shelf`)
  const said = (tree: ReturnType<typeof mount>, id: string) => tree.get(`.prks-folder-tree__row[data-folder-id="${id}"] [data-shelf-text]`).text()

  it('counts the files of the folder, or those below a folder with only subfolders', () => {
    const tree = mount(FolderTree, { props: { folders: FOLDERS } })
    expect(shelf(tree, 'Area').attributes('title')).toBe('4 files in subfolders: 1 completed, 3 paused')
    expect(said(tree, 'Area')).toBe('4 files in subfolders: 1 completed, 3 paused')
    expect(shelf(tree, 'Deep').attributes('title')).toBe('1 file: 1 completed')
    expect(said(tree, 'Deep')).toBe('1 completed')
    expect(shelf(tree, 'Empty').exists()).toBe(false)
  })

  it('shows no shelf whose numbers are not known any more', () => {
    const folders = FOLDERS.map((folder) => (folder.id === 'Deeper' ? { ...folder, status_counts: undefined } : folder))
    const tree = mount(FolderTree, { props: { folders } })
    expect(['Area', 'Deep', 'Deeper'].map((id) => shelf(tree, id).exists())).toEqual([false, true, false])
  })

  it('leaves the shelves out beside an open folder', () => {
    expect(mount(FolderTree, { props: { folders: FOLDERS, variant: 'detail' } }).find('.prks-folder-shelf').exists()).toBe(false)
  })

  it('raises the books once, and not with reduced animations', async () => {
    const finish = vi.fn()
    const animate = vi.fn((_frames: Keyframe[]) => ({ finish }))
    Object.defineProperty(SVGElement.prototype, 'animate', { value: animate, configurable: true })
    try {
      const tree = mount(FolderTree, { props: { folders: FOLDERS } })
      expect(animate.mock.calls.map(([frames]) => frames.map(({ transform }) => transform))).toEqual([['scaleY(0)', 'none'], ['scaleY(0)', 'none']])
      await tree.setProps({ folders: [] })
      await tree.setProps({ folders: FOLDERS, expandedIds: new Set(['Area']) })
      expect(animate).toHaveBeenCalledTimes(2)
      expect(finish).not.toHaveBeenCalled()
      chooseAnimations('reduced')
      expect(finish).toHaveBeenCalledTimes(2)
      mount(FolderTree, { props: { folders: FOLDERS } })
      expect(animate).toHaveBeenCalledTimes(2)
    } finally {
      Reflect.deleteProperty(SVGElement.prototype, 'animate')
    }
  })
})
