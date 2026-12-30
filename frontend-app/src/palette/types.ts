/** What the keys do with a row. */
export interface PaletteRowHints {
  enter: 'open' | 'choose' | ''
  newTab: boolean
  split: boolean
}

/** One painted command-palette row. Execution fields stay in the engine. */
export interface PaletteRowView {
  index: number
  id: string
  label: string
  shortLabel?: string
  subtitle: string
  /** A second line under the subtitle. */
  note?: string
  /** What the row does, when its label alone names a thing. */
  action?: string
  /** The action adds something, so a plus stands before it. */
  actionAdds?: boolean
  /** Shown at the end of the row, as a page and a day. */
  detail?: string
  /** Listed with the reason in `subtitle`, and it does nothing. */
  unavailable?: boolean
  /** Its heading has the button that clears the last searches. */
  clears?: boolean
  hints?: PaletteRowHints
  icon: string
  color?: string
  section: string
  /** Section heading rendered before this row, or empty when the section continues. */
  heading: string
  canSplit?: boolean
}

export type PaletteScope = 'all' | 'create'
export type PaletteNavigationTarget = 'current' | 'new-tab' | 'tile'

/**
 * Read model published by `command-palette.js`. Vue paints it and does not
 * search, rank, or dispatch.
 */
export interface PaletteView {
  open: boolean
  title: string
  placeholder: string
  query: string
  scope: PaletteScope
  navigationTarget: PaletteNavigationTarget
  createMode: boolean
  activeIndex: number
  activeDescendant: string
  rows: readonly PaletteRowView[]
  status: string
  /** The rows show the status already. */
  statusQuiet?: boolean
  /** The number of results of a typed query, for screen readers. */
  count?: string
  /** What else the keys do while a limit such as `!a` is typed. */
  hints?: string
  orientation?: string
  showHints: boolean
  revision: number
}

export interface PalettePointerEvent {
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}
