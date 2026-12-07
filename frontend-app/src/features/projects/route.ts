import type { PrksRouteInstanceBase } from '../../route-surface/route-instance'

export interface ProjectsIndexRouteInstance extends PrksRouteInstanceBase {
  readonly name: 'projects'
  readonly params: Record<string, never>
}

export interface ProjectDetailRouteInstance extends PrksRouteInstanceBase {
  readonly name: 'project-detail'
  readonly params: { readonly projectId: string }
}
