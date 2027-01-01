/**
 * Work metadata edit session.
 *
 * The draft and baseline are what the form opened with and what the user has
 * typed since. They are not the server base. Saves measure against the
 * acknowledged observed fields in the durable editor. A pending overlay may
 * seed a new session; it must not become the baseline later, and it must not
 * be what a save diffs against.
 */

export const WORK_META_FIELDS = [
  'title',
  'status',
  'doc_type',
  'year',
  'published_date',
  'publisher',
  'location',
  'edition',
  'journal',
  'volume',
  'issue',
  'pages',
  'isbn',
  'doi',
  'source_url',
  'abstract',
  'thumb_page',
  'author_text',
  'citation_style',
  'language',
  'copy_kind',
  'copy_place',
  'borrowed_until',
  'quote_permission',
  'archive_name',
  'archive_collection',
  'archive_box',
  'archive_folder',
  'my_summary',
] as const

export type WorkMetaField = (typeof WORK_META_FIELDS)[number]

export type WorkMetaDraft = Record<WorkMetaField, string>


const PDF_BIB_FIELDS: readonly WorkMetaField[] = [
  'author_text',
  'year',
  'published_date',
  'publisher',
  'location',
  'edition',
  'journal',
  'volume',
  'issue',
  'pages',
  'isbn',
  'doi',
  'source_url',
  'abstract',
  'thumb_page',
  'citation_style',
  'language',
  'copy_kind',
  'copy_place',
  'borrowed_until',
  'quote_permission',
  'archive_name',
  'archive_collection',
  'archive_box',
  'archive_folder',
  'my_summary',
]

/** What a file with a player lacks: it has no PDF page, and its address is in the source section. */
const NOT_WITH_PLAYER: readonly WorkMetaField[] = ['source_url', 'thumb_page']

export function blankWorkMetaDraft(): WorkMetaDraft {
  const draft = {} as WorkMetaDraft
  for (const field of WORK_META_FIELDS) draft[field] = ''
  return draft
}

export function cloneWorkMetaDraft(source: Partial<Record<string, unknown>> | null | undefined): WorkMetaDraft {
  const draft = blankWorkMetaDraft()
  if (!source) return draft
  for (const field of WORK_META_FIELDS) {
    const value = source[field]
    draft[field] = value == null ? '' : String(value)
  }
  return draft
}

export function workMetaGroupFields(group: string, formKind: string): readonly WorkMetaField[] {
  if (group === 'identity') return ['title', 'doc_type']
  if (group === 'status') return ['status']
  if (group === 'bib') {
    if (formKind === 'video') return ['author_text', 'citation_style', 'my_summary']
    return formKind === 'reader' ? PDF_BIB_FIELDS.filter((field) => !NOT_WITH_PLAYER.includes(field)) : PDF_BIB_FIELDS
  }
  return []
}

export function workMetaDraftIsDirty(
  draft: Partial<Record<string, unknown>> | null | undefined,
  baseline: Partial<Record<string, unknown>> | null | undefined,
): boolean {
  if (!draft || !baseline) return false
  return WORK_META_FIELDS.some((field) => String(draft[field] ?? '') !== String(baseline[field] ?? ''))
}

/**
 * A successful group save moves the baseline of its fields to the saved values.
 * A field typed past them stays dirty. The draft itself is left alone.
 */
export function commitWorkMetaBaseline(
  baseline: WorkMetaDraft,
  snapshot: Partial<Record<string, unknown>>,
  fields: readonly string[],
): void {
  for (const field of fields) {
    if (!(WORK_META_FIELDS as readonly string[]).includes(field)) continue
    const key = field as WorkMetaField
    baseline[key] = snapshot[key] == null ? '' : String(snapshot[key])
  }
}

/**
 * An acknowledgement moves an unfocused field's baseline. It rewrites the draft
 * only where the draft had no unsaved edit, so an edit typed past it stays.
 * `replace` is the user's explicit choice of the server value: it discards that edit.
 */
export function acceptWorkMetaField(
  draft: WorkMetaDraft,
  baseline: WorkMetaDraft,
  field: string,
  value: unknown,
  focusedField: string,
  replace = false,
): void {
  if (!(WORK_META_FIELDS as readonly string[]).includes(field)) return
  if (focusedField === field) return
  const key = field as WorkMetaField
  const next = value == null ? '' : String(value)
  if (replace || String(draft[key] ?? '') === String(baseline[key] ?? '')) draft[key] = next
  baseline[key] = next
}

export interface WorkMetaSessionView {
  destroyed?: boolean
  mode?: string
  session?: number
  draftWorkId?: string
  /** Null while beginRoute has cleared the entity and the same Work is coming back. */
  entityWorkId?: string | null
  routeName?: string | null
  routeWorkId?: string | null
  panelOwnerTabId?: string | null
  tabId?: string
}

/**
 * True only while this edit session still owns this Work.
 * A bumped token, a different route, a different entity, or a panel that now
 * shows another tab means an in-flight save must not write and must not settle.
 */
export function workMetaSessionStill(view: WorkMetaSessionView, workId: string, session: number): boolean {
  if (!view || view.destroyed) return false
  if (view.mode !== 'metadata') return false
  if (view.session !== session) return false
  if (!workId || String(view.draftWorkId || '') !== String(workId)) return false
  if (view.entityWorkId && String(view.entityWorkId) !== String(workId)) return false
  if (view.routeName === 'work' && view.routeWorkId && String(view.routeWorkId) !== String(workId)) return false
  if (view.panelOwnerTabId && view.tabId && String(view.panelOwnerTabId) !== String(view.tabId)) return false
  return true
}
