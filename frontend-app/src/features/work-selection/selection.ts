import { shallowRef } from 'vue'
import type { WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import type { FileSheet } from '../work-menu/actions'

export type SheetKind = 'review' | 'status' | 'folder' | 'tags' | 'cite'

/** What Select mode (`frontend/js/work-selection.js`) says: it owns the selection and saves the changes. */
export interface SelectionView {
  readonly active: boolean
  /** Another number is another selection. */
  readonly session: number
  readonly ids: readonly string[]
  readonly submitting: boolean
  readonly sheet: SheetKind | null
  /** The one file that the window is open for, without Select mode. */
  readonly file: FileSheet | null
  readonly error: string
}

export interface SelectionFile {
  readonly title: string
  readonly meta: string
  readonly shown: boolean
  readonly video: boolean
}

export interface BulkTag {
  readonly id: string
  readonly name: string
  readonly color?: string
}

export type BulkPayload = { readonly work_ids: readonly string[] } & (
  | { readonly action: 'set_status'; readonly status: WorkStatus }
  | { readonly action: 'move_folder'; readonly folder_id: string | null }
  | { readonly action: 'add_tags' | 'remove_tags'; readonly tag_ids: readonly string[] }
)

export interface BulkNames {
  readonly folder?: string
  readonly tag?: string
  readonly tags?: ReadonlyMap<string, BulkTag>
}

/** What the window asks of the part that shows one kind of change. */
export interface SheetPart {
  /** Something is chosen that can be saved. */
  readonly ready: boolean
  /** What the button will do, as a question or a hint. */
  readonly confirm?: string
  readonly problem?: string
  readonly applyLabel?: string
  /** A copy or a download runs: the window stays. */
  readonly busy?: boolean
  apply?(): unknown
}

const NONE: SelectionView = { active: false, session: 0, ids: [], submitting: false, sheet: null, file: null, error: '' }
export const selection = shallowRef<SelectionView>(NONE)

export function targetIds(): readonly string[] {
  const { file, ids } = selection.value
  return file ? [file.id] : ids
}

export function filesText(count: number): string {
  return t('bulk.files', { count })
}

export function registerWorkSelection(target: Window): void {
  target.prksShowWorkSelection = (view) => { selection.value = view }
}

export function resetSelectionForTests(): void {
  selection.value = NONE
}
