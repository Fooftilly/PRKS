import type { ProjectDestination } from '../../routing/route-model'
import { createVNode } from 'vue'
import {
  presentRouteSurface,
  registerEarlyRoutePresenter,
  registerRouteWindowBridge,
  type RouteSurfaceOwner,
} from '../../route-surface/lifecycle'
import { browserProjectIntents, type ProjectIntentOwner } from './intents'
import ProjectDetailRoute from './ProjectDetailRoute.vue'
import ProjectsIndexRoute from './ProjectsIndexRoute.vue'
import type { ProjectDetailRouteInstance, ProjectsIndexRouteInstance } from './route'
import { registerProjectDraftLeave } from './leave'
import { addPassageToProject } from './add-passage'
import { projectRecords, readProjectTitle } from './records'
import { projectHref } from './view'

const PROJECTS_FEATURE = 'projects'
const PROJECT_DETAIL_FEATURE = 'project-detail'

type ProjectsOwner = RouteSurfaceOwner & ProjectIntentOwner

export interface ProjectsIndexPresentInput {
  owner: ProjectsOwner
  host: HTMLElement
  generation?: number
  shell?: boolean
}

export interface ProjectDetailPresentInput extends ProjectsIndexPresentInput {
  projectId: string
  destination?: ProjectDestination
}

/**
 * Paint one owner's Research Projects index. The page reads and writes
 * through the Projects records and the shared QueryClient; the coordinator
 * only keeps the offline gate in front of it.
 */
export function presentProjectsIndex(input: ProjectsIndexPresentInput): void {
  if (!input || !input.owner || typeof input.owner !== 'object') return
  const owner = input.owner
  const route: Omit<ProjectsIndexRouteInstance, 'generation'> & { generation?: number } = {
    name: 'projects',
    canonicalHash: '#/projects',
    params: {},
    ownsMainShell: input.shell !== false,
    generation: input.generation,
  }
  presentRouteSurface({
    owner,
    host: input.host,
    route,
    render: (generation) =>
      createVNode(ProjectsIndexRoute, { intents: browserProjectIntents(owner, generation), generation }),
  })
}

function validProjectId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Paint one owner's Research Project detail. The page reads the Project itself. */
export function presentProjectDetail(input: ProjectDetailPresentInput): boolean {
  if (!input || !input.owner || typeof input.owner !== 'object' || !validProjectId(input.projectId)) return false
  const owner = input.owner
  const { projectId, destination } = input
  const route: Omit<ProjectDetailRouteInstance, 'generation'> & { generation?: number } = {
    name: 'project-detail',
    canonicalHash: projectHref(projectId, destination),
    params: destination ? { projectId, destination } : { projectId },
    ownsMainShell: input.shell !== false,
    generation: input.generation,
  }
  presentRouteSurface({
    owner,
    host: input.host,
    route,
    render: (generation) =>
      createVNode(ProjectDetailRoute, {
        key: projectId,
        projectId,
        destination,
        isFocused: () => window.prksTabContextIsFocused?.(owner) ?? true,
        intents: browserProjectIntents(owner, generation),
      }),
  })
  return true
}

function isRequest(value: unknown, feature: string): value is ProjectDetailPresentInput & { feature: string } {
  if (!value || typeof value !== 'object') return false
  const record = value as { feature?: unknown; owner?: unknown }
  return record.feature === feature && !!record.owner
}

export function registerProjectsBridge(target: Window = window): void {
  registerRouteWindowBridge(target)
  target.prksReadProjectTitle = (projectId, signal) => readProjectTitle(projectId, signal)
  target.prksProjectRecords = projectRecords()
  target.prksAddPassageToProject = (capture, workTitle, shown) =>
    addPassageToProject(capture, workTitle, target.prksProjectRecords!, shown)
  registerProjectDraftLeave(target)
  registerEarlyRoutePresenter(
    PROJECTS_FEATURE,
    (request, host) => {
      if (!isRequest(request, PROJECTS_FEATURE)) return false
      const { owner, generation, shell } = request
      presentProjectsIndex({ owner, host, generation, shell })
      return true
    },
    target,
  )
  registerEarlyRoutePresenter(
    PROJECT_DETAIL_FEATURE,
    (request, host) => {
      if (!isRequest(request, PROJECT_DETAIL_FEATURE)) return false
      const { owner, projectId, destination, generation, shell } = request
      return presentProjectDetail({ owner, host, projectId, destination, generation, shell })
    },
    target,
  )
}
