import { FOLDER_LIBRARY_FILES_FILTER_KEY, FOLDER_LIBRARY_FILTER_KEY } from '../features/folder-library/types'
import {
  ARGUMENT_INDEX_FILTER_KEY,
  CONCEPT_INDEX_FILTER_KEY,
  PEOPLE_LIBRARY_FILTER_KEY,
  POSITION_INDEX_FILTER_KEY,
  PROJECT_INDEX_FILTER_KEY,
} from '../features/stored-filter'

/**
 * The tab's sessionStorage names that hold filter text a person typed. They are not named per account, so a
 * removal of an account's browser data clears them (#1784).
 */
export function libraryFilterStoredNames(): { keys: string[] } {
  return {
    keys: [
      FOLDER_LIBRARY_FILTER_KEY,
      FOLDER_LIBRARY_FILES_FILTER_KEY,
      PEOPLE_LIBRARY_FILTER_KEY,
      CONCEPT_INDEX_FILTER_KEY,
      POSITION_INDEX_FILTER_KEY,
      ARGUMENT_INDEX_FILTER_KEY,
      PROJECT_INDEX_FILTER_KEY,
    ],
  }
}

export function registerLibraryFilterNames(target: Window = window): void {
  target.prksLibraryFilterStoredNames = libraryFilterStoredNames
}
