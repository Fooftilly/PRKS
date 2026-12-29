import {
  ProjectUnavailable, projectServerRead, readEffectiveProject, refreshProjectOperations, waitingChanges,
  type ProjectStore,
} from './records'

/**
 * The link has what "Add to a project" gave it. A note or another role is work
 * of the user. Rejects when nobody can tell: a deletion names no revision, so
 * the server would take a newer note with the link.
 */
export async function linkAsMade(projectId: string, linkId: string): Promise<boolean> {
  const waiting = await waitingChanges(linkId)
  if (waiting.some(({ operation }) => operation !== 'CREATE_PROJECT_LINK')) return false
  // A link the server has not confirmed is known to this device only.
  if (waiting.length) return true
  if (!await readEffectiveProject(projectId)) return true
  const server = projectServerRead(projectId)
  if (!server) throw new ProjectUnavailable()
  const link = server.links.find(({ id }) => id === linkId)
  return !!link && !link.note && !link.locator && link.revision === 0
}

/** The store takes the deletion in this call, as `writeBack` needs it. */
export function removeQueuedLink(projectId: string, linkId: string, label: string): Promise<unknown> {
  const store = window.prksSync?.store as Partial<ProjectStore> | undefined
  if (!store?.deleteProjectRecord) return Promise.reject(new Error('The durable queue is not available.'))
  return store.deleteProjectRecord('link', projectId, linkId, label).finally(refreshProjectOperations)
}
