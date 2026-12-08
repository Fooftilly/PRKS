import { shallowRef, type ShallowRef } from 'vue'
import { isAdoptable } from '../../lifecycle/editor-recovery/lineage'
import type { EditorRecoveryRuntime } from '../../lifecycle/editor-recovery/runtime'
import { isEarlierLibrary, type DraftRecord } from '../../lifecycle/editor-recovery/schema'
import type { DraftWriter } from '../../lifecycle/editor-recovery/writer'

const KIND = 'project-record'

export interface DraftSubject {
  /** `project` is the overview editor of the Project itself. */
  kind: 'project' | 'link' | 'question'
  id: string
}

/** What an open editor holds that is not saved. */
export interface DraftText {
  record: DraftSubject
  /** The record's name when the editor opened. */
  title: string
  /** The typed text, for reading and copying. */
  fields: { label: string; value: string }[]
  /** The changed fields by name, for opening the editor again. */
  changes: Record<string, string>
  /** The values of the changed fields in the copy the changes were typed on. */
  opened: Record<string, string>
  /** The record's revision the changes were typed on; null when unknown. */
  baseRevision: number | null
}

/** A draft an earlier page of this browser left behind. */
export interface RecoveredDraft extends DraftText {
  draftId: string
  updatedAt: number
  /** Read and copy only: typed against an earlier Library, or its last edit is missing. */
  reviewOnly: boolean
  /** The stored text is older than the last edit, which was too large to keep. */
  tailMissing: boolean
  source: DraftRecord
}

export interface ProjectDrafts {
  /** The drafts of this Project that no live page holds. */
  readonly recovered: ShallowRef<readonly RecoveredDraft[]>
  /** Keeps `text` for the editor `key`; null lets its draft go. */
  hold(key: string, text: DraftText | null): void
  /** Reads the drafts earlier pages left. */
  load(): Promise<void>
  /** Makes a recovered draft the editor `key`'s own. False when another page took it first. */
  take(key: string, draft: RecoveredDraft, usable?: () => boolean): Promise<boolean>
  discard(draft: RecoveredDraft): Promise<void>
  /** The Save of the editor `key` ended: a draft `close` kept for it goes when `saved`, and stays stored otherwise. */
  settle(key: string, saved: boolean): void
  /**
   * Lets the drafts of this page go: the researcher saved, cancelled or confirmed leaving.
   * A draft whose key is in `saving` stays stored until `settle` names it.
   */
  close(saving?: ReadonlySet<string>): void
}

/** The open pages of each Project that list recovered drafts. */
const lists = new Map<string, Set<() => void>>()

/** A draft of `projectId` became recoverable while its pages stayed open. */
function listAgain(projectId: string): void {
  for (const load of [...(lists.get(projectId) ?? [])]) load()
}

function pageRuntime(): EditorRecoveryRuntime | null {
  try {
    return window.prksEditorRecovery?.runtime?.() ?? null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** The draft a stored body describes, or null for a body this build cannot read. */
export function parseDraftText(body: string): DraftText | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.record) || !isRecord(parsed.changes)) return null
  const { kind, id } = parsed.record
  if ((kind !== 'project' && kind !== 'link' && kind !== 'question') || typeof id !== 'string' || !id) return null
  const changes: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed.changes)) {
    if (typeof value === 'string') changes[name] = value
  }
  const opened: Record<string, string> = {}
  for (const [name, value] of Object.entries(isRecord(parsed.opened) ? parsed.opened : {})) {
    if (typeof value === 'string') opened[name] = value
  }
  const fields = (Array.isArray(parsed.fields) ? parsed.fields : []).flatMap((field) =>
    isRecord(field) && typeof field.label === 'string' && typeof field.value === 'string'
      ? [{ label: field.label, value: field.value }]
      : [],
  )
  const baseRevision = Number.isSafeInteger(parsed.baseRevision) ? (parsed.baseRevision as number) : null
  return { record: { kind, id }, title: typeof parsed.title === 'string' ? parsed.title : '', fields, changes, opened, baseRevision }
}

/**
 * Unsaved editor text of one Project page, kept in the browser's editor
 * recovery storage. A Save puts the change in the durable queue, so the draft
 * goes when its editor closes. A reload or a crash closes nothing: the next
 * page of this browser lists what it left.
 */
export function projectDrafts(projectId: string, paneId: string): ProjectDrafts {
  const recovered = shallowRef<readonly RecoveredDraft[]>([])
  /** `adopted`: a recovered draft that its editor has not written since. */
  const held = new Map<string, { writer: DraftWriter; generation: number; adopted?: boolean }>()
  /** Writers of a closed page whose Save has not ended. */
  const leaving = new Map<string, DraftWriter>()
  let closed = false
  /** A listing that started before a newer one does not publish. */
  let listings = 0
  /** Drafts taken or discarded on this page: a listing that read them earlier leaves them out. */
  const handled = new Set<string>()

  function letGo(writer: DraftWriter): void {
    void writer
      .discard()
      .catch(() => undefined)
      .then(() => writer.release())
      .catch(() => undefined)
  }

  const listed = (): void => void drafts.load()
  lists.set(projectId, (lists.get(projectId) ?? new Set()).add(listed))

  const drafts: ProjectDrafts = {
    recovered,

    hold(key, text) {
      if (closed) return
      const known = held.get(key)
      if (!text) {
        if (known) {
          held.delete(key)
          letGo(known.writer)
        }
        return
      }
      const runtime = pageRuntime()
      if (!runtime) return
      let entry = known
      if (!entry) {
        try {
          const writer = runtime.writers.openWriter({
            kind: KIND,
            entityType: 'project',
            entityId: projectId,
            paneId,
            base: {
              revision: text.baseRevision,
              length: null,
              fingerprint: null,
              source: text.baseRevision === null ? 'unknown' : 'server',
            },
          })
          entry = { writer, generation: 0 }
        } catch {
          return
        }
        held.set(key, entry)
        void runtime.start().catch(() => undefined)
      }
      entry.adopted = false
      entry.generation += 1
      entry.writer.edit(entry.generation, JSON.stringify(text, null, 1))
    },

    async load() {
      const runtime = pageRuntime()
      if (!runtime || closed) return
      const mine = ++listings
      try {
        await runtime.start()
        await runtime.scanEmergency()
        const found: RecoveredDraft[] = []
        for (const record of await runtime.store.listByEntity(KIND, projectId)) {
          if (record.status === 'discarded' || !isAdoptable(await runtime.classify(record))) continue
          const row = await runtime.store.getBody(record.draftId)
          const text = row && row.generation === record.generation ? parseDraftText(row.body) : null
          if (!text) continue
          found.push({
            ...text,
            draftId: record.draftId,
            updatedAt: record.updatedAt,
            tailMissing: record.status === 'tail-missing',
            reviewOnly: record.status === 'tail-missing' || isEarlierLibrary(record.base, runtime.epoch),
            source: record,
          })
        }
        if (closed) return
        if (mine !== listings) return
        recovered.value = found.filter((draft) => !handled.has(draft.draftId)).sort((a, b) => a.updatedAt - b.updatedAt)
      } catch {
        // Recovery storage is not available: the page works without it.
      }
    },

    async take(key, draft, usable = () => true) {
      const runtime = pageRuntime()
      if (!runtime || closed || draft.reviewOnly) return false
      let writer: DraftWriter | null = null
      try {
        writer = await runtime.writers.adopt(draft.source, { paneId })
      } catch {
        writer = null
      }
      // The last edit can go missing between the listing and the adoption.
      const now = writer ? await runtime.store.get(draft.draftId).catch(() => null) : null
      if (!writer || closed || !usable() || now?.status !== draft.source.status) {
        // The text stays stored: for the next page, or listed again on this one.
        if (writer) await writer.release().catch(() => undefined)
        await this.load()
        return false
      }
      handled.add(draft.draftId)
      recovered.value = recovered.value.filter((other) => other.draftId !== draft.draftId)
      const before = held.get(key)
      if (before) letGo(before.writer)
      held.set(key, { writer, generation: Math.max(draft.source.generation, writer.committedGeneration()), adopted: true })
      return true
    },

    async discard(draft) {
      const runtime = pageRuntime()
      handled.add(draft.draftId)
      recovered.value = recovered.value.filter((other) => other.draftId !== draft.draftId)
      if (!runtime) return
      try {
        const outcome = await runtime.discardReviewed({
          draftId: draft.draftId,
          pageInstanceId: draft.source.owner.pageInstanceId,
          generation: draft.source.generation,
          status: draft.source.status,
          kind: KIND,
          entityType: 'project',
          entityId: projectId,
        })
        if (outcome !== 'kept') return
      } catch {
        // The draft is still stored.
      }
      handled.delete(draft.draftId)
      await this.load()
    },

    settle(key, saved) {
      const writer = leaving.get(key)
      if (!writer) return
      leaving.delete(key)
      if (saved) letGo(writer)
      else {
        // A page opened while the Save waited skipped this live writer.
        void writer
          .release()
          .catch(() => undefined)
          .then(() => listAgain(projectId))
      }
    },

    close(saving = new Set()) {
      closed = true
      lists.get(projectId)?.delete(listed)
      for (const [key, entry] of held) {
        if (saving.has(key)) leaving.set(key, entry.writer)
        // Its text was never shown to be saved: the next page lists it.
        else if (entry.adopted) void entry.writer.release().catch(() => undefined)
        else letGo(entry.writer)
      }
      held.clear()
    },
  }
  return drafts
}
