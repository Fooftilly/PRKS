import { t } from '../../i18n'
import { createVNode } from 'vue'
import {
  presentRouteSurface,
  registerEarlyRoutePresenter,
  registerRouteWindowBridge,
  resetRouteSurfaceForTests,
  type RouteSurfaceOwner,
} from '../../route-surface/lifecycle'
import { closeTagsAliasModals, closeTagsMergeModals } from './closers'
import { browserTagsIntents, type TagsIntentOwner } from './intents'
import { buildTagsProjection, type TagsProjection } from './projection'
import type { TagsRouteInstance } from './route'
import TagsRoute from './TagsRoute.vue'

export interface TagsPresentInput {
  owner: RouteSurfaceOwner & TagsIntentOwner
  host: HTMLElement
  tags: unknown
  generation?: number
  /**
   * True when this owner is the Main shell. Recorded on the route instance.
   * The Tags sidebar is static copy; Vue does not publish it.
   */
  shell?: boolean
}

const TAGS_FEATURE = 'tags'

export interface TagsRefreshSink {
  set: ((message: string) => void) | null
}

const refreshSinks = new WeakMap<object, TagsRefreshSink>()

/** Keep the painted list and show the refresh failure on that owner. */
export function reportTagsRefreshFailure(owner: object | null | undefined, message: string): void {
  if (!owner) return
  const text = String(message || '').trim() || t('tags.error.refresh')
  refreshSinks.get(owner)?.set?.(text)
}

function isTagsEarlyRequest(
  value: unknown,
): value is Omit<TagsPresentInput, 'host'> & { feature: typeof TAGS_FEATURE } {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<TagsPresentInput> & { feature?: unknown }
  return record.feature === TAGS_FEATURE && !!record.owner && 'tags' in record
}

/**
 * Paint one owner's Tags vocabulary page. The coordinator has already loaded
 * `fetchTags({ usage: true })`. Vue does not fetch it.
 */
export function presentTags(input: TagsPresentInput): void {
  if (!input || !input.owner || typeof input.owner !== 'object') return
  const owner = input.owner
  const tags = input.tags
  const route: Omit<TagsRouteInstance, 'generation'> & { generation?: number } = {
    name: 'tags',
    canonicalHash: '#/tags',
    params: {},
    ownsMainShell: input.shell !== false,
    generation: input.generation,
  }
  presentRouteSurface({
    owner,
    host: input.host,
    route,
    render: (generation) => {
      const projection: TagsProjection = buildTagsProjection({ tags, generation })
      const refreshSink = refreshSinks.get(owner) ?? { set: null }
      refreshSinks.set(owner, refreshSink)
      // A reload repaints the page in place; a new visit starts without its filter and dialogs.
      return createVNode(TagsRoute, {
        key: generation,
        projection,
        intents: browserTagsIntents(owner, generation),
        refreshSink,
      })
    },
  })
}

export function resetTagsSessionForTests(): void {
  resetRouteSurfaceForTests()
}

export function registerTagsBridge(target: Window = window): void {
  registerRouteWindowBridge(target)
  target.prksVueCloseTagsAliasModal = closeTagsAliasModals
  target.prksVueCloseTagsMergeModal = closeTagsMergeModals
  target.prksVueReportTagsRefreshFailure = reportTagsRefreshFailure
  registerEarlyRoutePresenter(
    TAGS_FEATURE,
    (request, host) => {
      if (!isTagsEarlyRequest(request)) return false
      const { owner, tags, generation, shell } = request
      presentTags({ owner, host, tags, generation, shell })
      return true
    },
    target,
  )
}
