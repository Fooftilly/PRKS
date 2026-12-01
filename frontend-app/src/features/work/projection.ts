import type {
  EffectiveWork,
  WorkRouteAvailability,
  WorkRouteLifecycle,
  WorkRouteOwnerContext,
  WorkRouteProjectInput,
  WorkRouteProjection,
  WorkRouteProvenance,
} from './types'

const RESOURCE = 'workRouteProjection'
const PLACEMENT_FIELDS = ['folder_id', 'folder_title', 'playlist_id', 'playlist_title'] as const

function cloneWork(work: EffectiveWork | null): EffectiveWork | null {
  if (!work) return null
  if (typeof structuredClone === 'function') return structuredClone(work)
  return JSON.parse(JSON.stringify(work)) as EffectiveWork
}

/** Folder and playlist fields move together onto a distinct effective record. */
function withPlacement(base: EffectiveWork, placed: EffectiveWork): EffectiveWork {
  const next: EffectiveWork = { ...base }
  for (const field of PLACEMENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(placed, field)) next[field] = placed[field]
  }
  return next
}

function freezeProjection(projection: WorkRouteProjection): WorkRouteProjection {
  return Object.freeze(projection)
}

/**
 * Shape a route result the coordinator has already resolved.
 * Pending deletion never publishes the cached row.
 * A ready result without a Work is not-found, not a fake Work.
 */
export function projectWorkRoute(input: WorkRouteProjectInput): WorkRouteProjection {
  const workId = String(input.workId)
  let availability: WorkRouteAvailability = input.availability
  const lifecycle: WorkRouteLifecycle = input.lifecycle
  let provenance: WorkRouteProvenance = input.provenance
  let work = input.work
  let effectiveWork = input.effectiveWork ?? null

  if (lifecycle === 'pending-delete') {
    availability = 'unavailable'
    work = null
    effectiveWork = null
  }
  if (lifecycle === 'unsent-create') {
    provenance = 'local-unsent'
  }
  if (work && String(work.id ?? '') !== workId) {
    work = null
    effectiveWork = null
    if (availability === 'ready') availability = 'not-found'
  }
  if (effectiveWork && String(effectiveWork.id ?? '') !== workId) effectiveWork = null
  if (availability !== 'ready') {
    work = null
    effectiveWork = null
  } else if (!work) {
    availability = 'not-found'
    effectiveWork = null
  }

  const storedWork = availability === 'ready' ? cloneWork(work) : null
  const storedEffective = storedWork
    ? (effectiveWork && effectiveWork !== work ? cloneWork(effectiveWork) : storedWork)
    : null

  return freezeProjection({
    workId,
    availability,
    lifecycle,
    provenance,
    ownerTabId: String(input.owner.tabId),
    ownerGeneration: input.owner.generation,
    work: storedWork,
    effectiveWork: storedEffective,
    recordOpen: input.recordOpen === true && availability === 'ready',
  })
}

function sameOwner(ctx: WorkRouteOwnerContext, projection: WorkRouteProjection, generation: number): boolean {
  return (
    !ctx.destroyed &&
    projection.ownerTabId === String(ctx.tabId) &&
    projection.ownerGeneration === generation &&
    ctx.isCurrent(generation)
  )
}

/**
 * Publish onto the originating TabContext. A stale generation publishes nothing.
 * The projection is stored as given. Rebuilding it would copy the Work again.
 * Editors receive `work`, never the metadata or role overlay.
 */
export function publishWorkRouteProjection(
  ctx: WorkRouteOwnerContext,
  generation: number,
  projection: WorkRouteProjection,
): WorkRouteProjection | null {
  if (!sameOwner(ctx, projection, generation)) return null
  ctx.setResource(RESOURCE, projection)
  if (projection.availability === 'ready' && projection.work) ctx.setEntity('work', projection.work)
  else ctx.setEntity('work', null)
  return projection
}

/**
 * A later folder/playlist placement may replace the Work on the same owner.
 * It does not record another open and does not touch any other pane.
 */
export function replaceWorkRoutePlacement(
  ctx: WorkRouteOwnerContext,
  generation: number,
  work: EffectiveWork | null,
): WorkRouteProjection | null {
  if (!ctx || ctx.destroyed || !ctx.isCurrent(generation)) return null
  const current = ctx.getResource(RESOURCE) as WorkRouteProjection | null
  if (!current || !sameOwner(ctx, current, generation)) return null
  if (!work || String(work.id ?? '') !== current.workId) return null
  if (current.availability !== 'ready') return null
  const effectiveSource = current.effectiveWork && current.effectiveWork !== current.work
    ? withPlacement(current.effectiveWork, work)
    : work
  return publishWorkRouteProjection(
    ctx,
    generation,
    projectWorkRoute({
      workId: current.workId,
      owner: { tabId: current.ownerTabId, generation: current.ownerGeneration },
      availability: 'ready',
      lifecycle: current.lifecycle,
      provenance: current.provenance,
      work,
      effectiveWork: effectiveSource,
      recordOpen: false,
    }),
  )
}

/** Genuine foreground open only. internalRefresh must not record another open. */
/**
 * The Work a merged-away route id now reads as, or null. The read of a
 * merged-away id answers with the target and `merged_from`; the route then
 * moves to the target instead of projecting a Work of another id.
 */
export function mergedWorkTarget(workId: string, workValue: unknown): string | null {
  if (!workValue || typeof workValue !== 'object') return null
  const { id, merged_from: mergedFrom } = workValue as { id?: unknown, merged_from?: unknown }
  if (mergedFrom !== workId || typeof id !== 'string' || !id || id === workId) return null
  return id
}

export function workOpenShouldRecord(internalRefresh: boolean, workValue: unknown): boolean {
  return !internalRefresh && !!workValue
}
