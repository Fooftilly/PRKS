import { t, type LiveText } from '../../i18n'
import { MutationObserver, type QueryClient } from '@tanstack/vue-query'
import { PrksApiError, serverExplanation } from '../../api/http'
import {
  addPublisherAlias,
  createPublisher,
  deletePublisher,
  removePublisherAlias,
  renamePublisher,
} from '../../api/publishers'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'

/** Owning TabContext fields Publisher intents need. Not a second route model. */
export interface PublishersIntentOwner {
  tabId?: string
  isCurrent?: (generation: number) => boolean
  lastResolvedRoute?: { name?: string } | null
  route?: { name?: string } | null
}

export type PublishersActionOutcome =
  | { status: 'success' }
  | { status: 'quiet' }
  | { status: 'error'; message: LiveText }

export interface PublishersIntents {
  openPublisher(name: string): void
  create(name: string): Promise<PublishersActionOutcome>
  rename(publisherId: string, name: string): Promise<PublishersActionOutcome>
  addAlias(publisherId: string, alias: string): Promise<PublishersActionOutcome>
  removeAlias(publisherId: string, alias: string): Promise<PublishersActionOutcome>
  remove(publisherId: string, name: string): Promise<PublishersActionOutcome>
}

const CREATE_FAILURE: LiveText = () => t('publishers.error.create')
const RENAME_FAILURE: LiveText = () => t('publishers.error.rename')
const ADD_FAILURE: LiveText = () => t('aliases.error.add')
const REMOVE_ALIAS_FAILURE: LiveText = () => t('aliases.error.remove')
const IN_USE: LiveText = () => t('publishers.error.inUse')
const DELETE_FAILURE: LiveText = () => t('publishers.error.delete')
const OFFLINE_MESSAGE = (): string => t('publishers.error.offline')

function quiet(): PublishersActionOutcome {
  return { status: 'quiet' }
}

function success(): PublishersActionOutcome {
  return { status: 'success' }
}

function failure(message: LiveText): PublishersActionOutcome {
  return { status: 'error', message }
}

/** The server's refusal text as sent; otherwise the action's own failure, resolved at render. */
function actionMessage(err: unknown, fallback: LiveText): LiveText {
  if (err instanceof PrksApiError && err.code === 'publisher_in_use') return IN_USE
  const explained = serverExplanation(err)
  return explained ? () => explained : fallback
}

/** True when the offline runtime refused the write and already told the user. */
function offlineBlocked(): boolean {
  return window.prksOfflineGuardMutation?.(OFFLINE_MESSAGE()) === true
}

export function ownsPublishers(
  owner: PublishersIntentOwner | null | undefined,
  generation: number,
): boolean {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!route && route.name === 'publishers'
}

/**
 * Publisher writes go through the typed client. Publishers are online-only:
 * there is no durable publisher queue and nothing is retried. `generation` is
 * this owner's: a confirm that outlives the pane does not write, and a write
 * that finishes late reports nothing to a replaced owner. Every write that was
 * sent, failed or not, invalidates every Publishers read, whichever pane it
 * came from.
 */
export function browserPublishersIntents(
  owner: PublishersIntentOwner | null,
  generation: number,
  queryClient: QueryClient = prksQueryClient(),
): PublishersIntents {
  async function write(run: () => Promise<unknown>, fallback: LiveText): Promise<PublishersActionOutcome> {
    if (offlineBlocked()) return quiet()
    // A mutation, not a bare call, so the client's mutation defaults (no
    // retry) and its transport-failure reporting apply.
    const mutation = new MutationObserver(queryClient, { mutationFn: run })
    let outcome: PublishersActionOutcome
    try {
      await mutation.mutate()
      outcome = success()
    } catch (err) {
      outcome = failure(actionMessage(err, fallback))
    } finally {
      mutation.reset()
    }
    // Once a write was sent, a failure cannot prove the server did not commit
    // it (a malformed or lost reply looks the same), so every attempt marks
    // Publishers stale. A failed refetch keeps the list on screen and shows on
    // the page. The refetch is not awaited: it does not change this write's
    // outcome, and must not delay it.
    void queryClient.invalidateQueries({ queryKey: prksQueryKeys.publishers.all() })
    return ownsPublishers(owner, generation) ? outcome : quiet()
  }

  return {
    openPublisher(name) {
      if (!ownsPublishers(owner, generation)) return
      window.prksNavigate?.(
        `#/search?publisher=${encodeURIComponent(name)}`,
        owner?.tabId ? { tabId: owner.tabId } : undefined,
      )
    },

    async create(name) {
      const next = String(name || '').trim()
      if (!ownsPublishers(owner, generation) || !next) return quiet()
      return write(() => createPublisher(next), CREATE_FAILURE)
    },

    async rename(publisherId, name) {
      const next = String(name || '').trim()
      if (!ownsPublishers(owner, generation) || !publisherId || !next) return quiet()
      return write(() => renamePublisher(publisherId, next), RENAME_FAILURE)
    },

    async addAlias(publisherId, alias) {
      const next = String(alias || '').trim()
      if (!ownsPublishers(owner, generation) || !publisherId || !next) return quiet()
      return write(() => addPublisherAlias(publisherId, next), ADD_FAILURE)
    },

    async removeAlias(publisherId, alias) {
      if (!ownsPublishers(owner, generation) || !publisherId || !alias) return quiet()
      return write(() => removePublisherAlias(publisherId, alias), REMOVE_ALIAS_FAILURE)
    },

    async remove(publisherId, name) {
      if (!ownsPublishers(owner, generation) || !publisherId) return quiet()
      const confirm = window.prksConfirmDestructive
      if (typeof confirm !== 'function') return quiet()
      const label = name || publisherId
      const confirmed = await confirm({
        title: t('publishers.deleteConfirm.title', { name: label }),
        message: t('publishers.deleteConfirm.message'),
        confirmLabel: t('publishers.deletePublisher'),
      })
      if (!confirmed || !ownsPublishers(owner, generation)) return quiet()
      return write(() => deletePublisher(publisherId), DELETE_FAILURE)
    },
  }
}
