/**
 * Typed search request and result shapes shared by Search and Saved View detail.
 * The query codec is `codec.ts` (`definitionFromRoute`, `hashFromDefinition`,
 * `optionsFromDefinition`, `summaryText`). `PrksRouteInstance` records the
 * already-parsed search params; it does not replace that codec or parse hashes.
 * Rows are the coordinator's already-effective server results, not a second Work store.
 */

/** `paper` finds only the files on paper; '' does not filter. */
export type CopyKind = '' | 'paper'

export interface SearchRequest {
  readonly q: string
  readonly tag: string
  readonly author: string
  readonly publisher: string
  readonly copy_kind: CopyKind
  readonly copy_place: string
  readonly any: boolean
}

/** One criterion of a submitted search. Without `copy_kind` there is no place. */
export type SearchCriterion = 'q' | 'author' | 'publisher' | 'copy_kind' | 'copy_place'

/** The Saved View a search was opened from, at the revision that was opened (null: not known). */
export interface SearchSource {
  readonly id: string
  readonly revision: number | null
}

export interface SearchResultRow {
  readonly id?: unknown
  readonly title?: unknown
  readonly abstract?: unknown
  readonly [field: string]: unknown
}

/** A search that has no answer. A refused search fails again until the user changes it. */
export interface SearchFailure {
  readonly message: () => string
  readonly canRetry: boolean
}

export interface SearchResultsProjection {
  readonly rows: readonly SearchResultRow[]
  /** The Folders with the Tag of a tag search. */
  readonly folders: readonly unknown[]
  /** Resolved at render time, so a shown message follows a language change. */
  readonly emptyMessage: () => string
  readonly failure: SearchFailure | null
  readonly generation: number
}

/** Unsubmitted form values. Local to the mounted Search surface. */
export interface SearchFormDraft {
  readonly any: boolean
  readonly q: string
  readonly author: string
  readonly publisher: string
  readonly copy_kind: CopyKind
  readonly copy_place: string
}
