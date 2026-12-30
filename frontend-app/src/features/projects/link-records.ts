import { shallowRef } from 'vue'
import type { PickerItem } from './picker'

export const LINK_RECORDS_MODAL = 'link-records-modal'

/** One opening of the window that links records to a Project or to one of its questions. */
export interface LinkRequest {
  readonly title: string
  /** The question that gets the links. */
  readonly context: string
  readonly items: readonly PickerItem[]
  /** The keys of what is linked here with this role. */
  linked(): ReadonlySet<string>
  passages(work: PickerItem): Promise<{ items: readonly PickerItem[]; unread: boolean }>
  /** Answers why the record was not linked, or null. */
  link(item: PickerItem): Promise<string | null>
}

export const linkRequest = shallowRef<LinkRequest | null>(null)
