import { t, type LiveText } from '../../i18n'
import type { TagsResume } from './projection'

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

export interface TagsIntentOptions {
  /**
   * The alias dialog this pane has open right now.
   * Null means the user closed it. A different id means they switched tags.
   * Absent means the caller has no live dialog to preserve.
   */
  openAliasTagId?: () => string | null
  /**
   * Whichever Tags dialog is current: alias, merge, or none.
   * A finishing write reloads this snapshot so it does not clear a newer dialog.
   */
  currentDialog?: () => TagsResume | null
}

export interface TagsIntents {
  openTag(name: string): void
  addAlias(tagId: string, alias: string): Promise<TagsActionOutcome>
  removeAlias(tagId: string, alias: string): Promise<TagsActionOutcome>
  remove(tagId: string, name: string): Promise<TagsActionOutcome>
  merge(sourceId: string, targetId: string, filter?: string): Promise<TagsActionOutcome>
}

const ADD_FAILURE: LiveText = () => t('aliases.error.add')
const REMOVE_ALIAS_FAILURE: LiveText = () => t('aliases.error.remove')
const MERGE_FAILURE: LiveText = () => t('tags.error.merge')
const DELETE_FAILURE: LiveText = () => t('tags.error.delete')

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

export function ownsTags(owner: TagsIntentOwner | null | undefined, generation: number): boolean {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!route && route.name === 'tags'
}

function deleteMessage(err: unknown): LiveText {
  const fn = window.prksTagVocabularyMessage
  if (typeof fn === 'function') return () => fn(err, 'delete')
  return actionMessage(err, DELETE_FAILURE)
}

function dialogResume(options: TagsIntentOptions | undefined, fallback: TagsResume | null): TagsResume | null {
  if (typeof options?.currentDialog === 'function') return options.currentDialog()
  if (typeof options?.openAliasTagId === 'function') {
    const openId = options.openAliasTagId()
    if (openId == null || String(openId) === '') return null
    return { aliasTagId: String(openId) }
  }
  return fallback
}

async function reloadIfCurrent(
  owner: TagsIntentOwner | null,
  generation: number,
  resume: TagsResume | null,
): Promise<TagsActionOutcome> {
  if (!owner || !ownsTags(owner, generation)) return quiet()
  const reload = window.prksReloadTagsVocabulary
  if (typeof reload !== 'function') return quiet()
  await reload(owner, generation, resume)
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
export function browserTagsIntents(
  owner: TagsIntentOwner | null,
  generation: number,
  options?: TagsIntentOptions,
): TagsIntents {
  return {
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
      return reloadIfCurrent(owner, generation, dialogResume(options, { aliasTagId: tagId }))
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
      return reloadIfCurrent(owner, generation, dialogResume(options, { aliasTagId: tagId }))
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
        return failure(deleteMessage(err))
      }
      if (!ownsTags(owner, generation)) return quiet()
      return reloadIfCurrent(owner, generation, dialogResume(options, null))
    },

    async merge(sourceId, targetId, filter) {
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
      /* A committed merge has superseded its own confirmation dialog.
       * Preserve only a NEWER dialog the user switched to in the meantime. */
      const resume = dialogResume(options, null)
      const nextResume = resume?.mergeSourceId === sourceId ? null : resume
      const refresh = filter ? { ...nextResume, merged: { sourceId, targetId, filter } } : nextResume
      return reloadIfCurrent(owner, generation, refresh)
    },
  }
}
