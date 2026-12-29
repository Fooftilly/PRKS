import { readEffectiveProject, refreshProjectOperations, type ProjectStore } from './records'

/** The link has what "Add to a project" gave it. A note or another role is work of the user. */
export async function linkAsMade(projectId: string, linkId: string): Promise<boolean> {
  const project = await readEffectiveProject(projectId).catch(() => null)
  if (!project) return true
  const link = project.links.find(({ id }) => id === linkId)
  return !!link && !link.note && !link.locator && link.revision === 0
}

/** The store takes the deletion in this call, as `writeBack` needs it. */
export function removeQueuedLink(projectId: string, linkId: string, label: string): Promise<unknown> {
  const store = window.prksSync?.store as Partial<ProjectStore> | undefined
  if (!store?.deleteProjectRecord) return Promise.reject(new Error('The durable queue is not available.'))
  return store.deleteProjectRecord('link', projectId, linkId, label).finally(refreshProjectOperations)
}
