import { describe, expect, it } from 'vitest'
import { FOLDER_LIBRARY_FILES_FILTER_KEY, FOLDER_LIBRARY_FILTER_KEY } from '../features/folder-library/types'
import { PEOPLE_LIBRARY_FILTER_KEY } from '../features/people/types'
import { registerLibraryFilterNames } from './library-filter-names'

describe('library filter names', () => {
  it('names every typed Library filter the tab keeps, for an account removal', () => {
    const target = {} as Window
    registerLibraryFilterNames(target)
    expect(target.prksLibraryFilterStoredNames?.().keys.sort()).toEqual(
      [FOLDER_LIBRARY_FILTER_KEY, FOLDER_LIBRARY_FILES_FILTER_KEY, PEOPLE_LIBRARY_FILTER_KEY].sort(),
    )
  })
})
