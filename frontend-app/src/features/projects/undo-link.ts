import { getProject, type ProjectDetail } from '../../api/projects'
import { refreshProjectOperations, waitingChanges, type ProjectStore } from './records'

const reads = new Map<string, Promise<ProjectDetail | null>>()

/** The Project from the server, never from the cache. The links of one Undo share one read. */
function serverProject(projectId: string): Promise<ProjectDetail | null> {
  const read = reads.get(projectId) ?? getProject(projectId).finally(() => reads.delete(projectId))
  reads.set(projectId, read)
  return read
}

/**
 * The link has what "Add to a project" gave it. A note or another role is work
 * of the user. Rejects when nobody can tell: a deletion names no revision, so
 * the server would take a newer note with the link.
 */
export async function linkAsMade(projectId: string, linkId: string): Promise<boolean> {
  const waiting = await waitingChanges(linkId)
  if (waiting.some(({ operation }) => operation !== 'CREATE_PROJECT_LINK')) return false
  // A creation that was never sent is known to this device only.
  if (waiting.length && waiting.every((op) => op.status === 'pending' && !op.attempt_count)) return true
  const project = await serverProject(projectId)
  const link = project?.links.find(({ id }) => id === linkId)
  // The server can still get the creation, and then a note of another device.
  if (waiting.length && !link) throw new Error('The answer to the new link is not known.')
  if (!project) return true
  return !!link && !link.note && !link.locator && link.revision === 0
}

/** The store takes the deletion in this call, as `writeBack` needs it. */
export function removeQueuedLink(projectId: string, linkId: string, label: string): Promise<unknown> {
  const store = window.prksSync?.store as Partial<ProjectStore> | undefined
  if (!store?.deleteProjectRecord) return Promise.reject(new Error('The durable queue is not available.'))
  return store.deleteProjectRecord('link', projectId, linkId, label).finally(refreshProjectOperations)
}
