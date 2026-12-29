import { t, type LiveText } from '../../i18n'
import type { AcknowledgedField, TagCloudRow } from './projection'

/** Owning TabContext fields Tag intents need. Not a second route model. */
export interface TagsIntentOwner {
  tabId?: string
  isCurrent?: (generation: number) => boolean
  lastResolvedRoute?: { name?: string } | null
  route?: { name?: string } | null
}

export type TagsActionOutcome =
  | { status: 'success' }
  | { status: 'quiet' }
  | { status: 'error'; message: LiveText }

export interface TagsIntents {
  openTag(name: string): void
  /** Reads the tags again, after the server answered a change of a tag. */
  refresh(): Promise<void>
  /** Paints the changes that wait on this device, after the queue changed. */
  queueChanged(): void
  create(name: string, known: readonly TagCloudRow[]): Promise<TagsActionOutcome>
  /** `base` is the field as the server had it when the user saw it. */
  setField(tagId: string, field: 'name' | 'color', value: string, base: AcknowledgedField): Promise<TagsActionOutcome>
  addAlias(tagId: string, alias: string): Promise<TagsActionOutcome>
  removeAlias(tagId: string, alias: string): Promise<TagsActionOutcome>
  remove(tagId: string, name: string): Promise<TagsActionOutcome>
  merge(sourceId: string, targetId: string): Promise<TagsActionOutcome>
}

const ADD_FAILURE: LiveText = () => t('aliases.error.add')
const REMOVE_ALIAS_FAILURE: LiveText = () => t('aliases.error.remove')
const MERGE_FAILURE: LiveText = () => t('tags.error.merge')
const DELETE_FAILURE: LiveText = () => t('tags.error.delete')
const CREATE_FAILURE: LiveText = () => t('tags.error.create')
const CHANGE_FAILURE: LiveText = () => t('tags.error.change')

function quiet(): TagsActionOutcome {
  return { status: 'quiet' }
}

function success(): TagsActionOutcome {
  return { status: 'success' }
}

function failure(message: LiveText): TagsActionOutcome {
  return { status: 'error', message }
}

/** The writer's own message as sent; otherwise the action's failure, resolved at render. */
function actionMessage(err: unknown, fallback: LiveText): LiveText {
  const said = err instanceof Error ? err.message.trim() : ''
  return said ? () => said : fallback
}

/** The edits of each pane outlive its intents, which every read replaces. */
const edits = new WeakMap<TagsIntentOwner, Map<string, string>>()

function editsOf(owner: TagsIntentOwner | null): Map<string, string> {
  const own = (owner && edits.get(owner)) ?? new Map<string, string>()
  if (owner) edits.set(owner, own)
  return own
}

export function ownsTags(owner: TagsIntentOwner | null | undefined, generation: number): boolean {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!route && route.name === 'tags'
}

function vocabularyMessage(err: unknown, action: 'create' | 'change' | 'delete', fallback: LiveText): LiveText {
  const fn = window.prksTagVocabularyMessage
  if (typeof fn === 'function') return () => fn(err, action)
  return actionMessage(err, fallback)
}

async function reloadIfCurrent(
  owner: TagsIntentOwner | null,
  generation: number,
): Promise<TagsActionOutcome> {
  if (!owner || !ownsTags(owner, generation)) return quiet()
  const reload = window.prksReloadTagsVocabulary
  if (typeof reload !== 'function') return quiet()
  await reload(owner, generation)
  if (!ownsTags(owner, generation)) return quiet()
  // The write landed. A failed refresh keeps the current list and reports
  // itself; it is not a failed add, remove, delete, or merge.
  return success()
}

/**
 * Tag writes stay on the classic wrappers. Alias HTTP is online-only.
 * Delete and merge are the durable vocabulary operations. `still` is this
 * owner's generation: a confirm that outlives the pane does not write, and a
 * write that finishes late does not repaint a replaced owner.
 */
export function browserTagsIntents(owner: TagsIntentOwner | null, generation: number): TagsIntents {
  /** One durable write; the page then shows it, also before the server has it. */
  async function queue(
    write: (() => Promise<unknown>) | undefined,
    action: 'create' | 'change',
    fallback: LiveText,
  ): Promise<TagsActionOutcome> {
    if (!ownsTags(owner, generation) || !write) return quiet()
    try {
      await write()
    } catch (err) {
      if (!ownsTags(owner, generation)) return quiet()
      return failure(vocabularyMessage(err, action, fallback))
    }
    return reloadIfCurrent(owner, generation)
  }

  return {
    async refresh() {
      await reloadIfCurrent(owner, generation)
    },

    queueChanged() {
      if (owner && ownsTags(owner, generation)) void window.prksTagsQueueChanged?.(owner, generation)
    },

    create(name, known) {
      const next = String(name || '').trim()
      const create = window.prksTagsCreate
      return queue(next && create ? () => create(next, known) : undefined, 'create', CREATE_FAILURE)
    },

    setField(tagId, field, value, base) {
      const next = String(value || '').trim()
      const set = window.prksTagsSetField
      return queue(tagId && next && set ? () => set(tagId, field, next, base, editsOf(owner)) : undefined, 'change', CHANGE_FAILURE)
    },

    openTag(name) {
      if (!ownsTags(owner, generation) || !name) return
      window.prksNavigate?.(
        `#/search?tag=${encodeURIComponent(name)}`,
        owner?.tabId ? { tabId: owner.tabId } : undefined,
      )
    },

    async addAlias(tagId, alias) {
      const next = String(alias || '').trim()
      if (!ownsTags(owner, generation) || !tagId || !next) return quiet()
      const add = window.prksTagsAddAlias
      if (typeof add !== 'function') return quiet()
      try {
        const outcome = await add(tagId, next)
        if (!outcome || !outcome.ok) return quiet()
      } catch (err) {
        if (!ownsTags(owner, generation)) return quiet()
        return failure(actionMessage(err, ADD_FAILURE))
      }
      return reloadIfCurrent(owner, generation)
    },

    async removeAlias(tagId, alias) {
      if (!ownsTags(owner, generation) || !tagId || alias == null) return quiet()
      const remove = window.prksTagsRemoveAlias
      if (typeof remove !== 'function') return quiet()
      try {
        const outcome = await remove(tagId, alias)
        if (!outcome || !outcome.ok) return quiet()
      } catch (err) {
        if (!ownsTags(owner, generation)) return quiet()
        return failure(actionMessage(err, REMOVE_ALIAS_FAILURE))
      }
      return reloadIfCurrent(owner, generation)
    },

    async remove(tagId, name) {
      if (!ownsTags(owner, generation) || !tagId) return quiet()
      const confirm = window.prksConfirmDestructive
      if (typeof confirm !== 'function') return quiet()
      const label = name || tagId
      const confirmed = await confirm({
        title: t('tags.deleteConfirm.title', { name: label }),
        message: t('tags.deleteConfirm.message'),
        confirmLabel: t('tags.deleteTag'),
      })
      if (!confirmed || !ownsTags(owner, generation)) return quiet()
      const remove = window.prksTagsDelete
      if (typeof remove !== 'function') return quiet()
      try {
        await remove(tagId, name)
      } catch (err) {
        if (!ownsTags(owner, generation)) return quiet()
        return failure(vocabularyMessage(err, 'delete', DELETE_FAILURE))
      }
      if (!ownsTags(owner, generation)) return quiet()
      return reloadIfCurrent(owner, generation)
    },

    async merge(sourceId, targetId) {
      if (!ownsTags(owner, generation) || !sourceId || !targetId || sourceId === targetId) return quiet()
      const merge = window.prksTagsMerge
      if (typeof merge !== 'function') return quiet()
      try {
        await merge(sourceId, targetId)
      } catch (err) {
        if (!ownsTags(owner, generation)) return quiet()
        return failure(actionMessage(err, MERGE_FAILURE))
      }
      if (!ownsTags(owner, generation)) return quiet()
      return reloadIfCurrent(owner, generation)
    },
  }
}
