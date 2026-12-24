import type { ComputedRef, InjectionKey } from 'vue'
import type { ProjectDetail, ProjectLink } from '../../api/projects'
import { t } from '../../i18n'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import {
  evidenceGroups, evidenceLabel, projectLinkFields, projectLinkGroups, projectStateLabel,
  questionForest, questionKindLabel, questionStateLabel, type QuestionNode,
} from './view'

export interface ProjectMatch {
  key: string
  icon: string
  context: string
  title: string
  excerpt: string
}

export const projectFindKey: InjectionKey<{
  current: ComputedRef<ProjectMatch | undefined>
  position: ComputedRef<string>
  multiple: ComputedRef<boolean>
  step: (direction: number) => void
  back: () => void
  close: () => void
}> = Symbol('projectFind')

/** One destination per record, in the same order as the detail page. */
export function findInProject(project: ProjectDetail, query: string): ProjectMatch[] {
  if (!query.trim()) return []
  const results: ProjectMatch[] = []
  function add(key: string, icon: string, context: string, title: string, fields: (string | null | undefined)[]) {
    const heading = matchingExcerpt(title, query)
    let excerpt = ''
    for (const field of fields) {
      if (field) excerpt = matchingExcerpt(field, query)
      if (excerpt) break
    }
    if (heading || excerpt) results.push({ key, icon, context, title: heading || title, excerpt: context.includes(excerpt) ? '' : excerpt })
  }
  function record(link: ProjectLink, owner?: string) {
    const [title, type, ...fields] = projectLinkFields(link)
    const role = owner ? evidenceLabel(link.role) : t('projects.detail.links')
    const context = [role, type, owner].filter(Boolean).join(' · ')
    add('link:' + link.id, 'link', context, title, [...fields, type, role])
  }
  function visit({ question: q, links, children }: QuestionNode, parent?: string) {
    const kind = questionKindLabel(q.kind)
    const state = questionStateLabel(q.state)
    add('question:' + q.id, q.kind === 'question' ? 'circle-help' : 'flag',
      [kind, state, parent].filter(Boolean).join(' · '), q.statement, [q.notes, q.resolution, kind, state])
    for (const group of evidenceGroups(links)) {
      for (const link of group.links) record(link, q.statement)
    }
    for (const child of children) visit(child, q.statement)
  }

  add('overview:' + project.id, 'clipboardList', t('projects.detail.overview'), project.title,
    [project.purpose, project.scope, project.description, projectStateLabel(project.state)])
  const forest = questionForest(project)
  for (const root of [...forest.questions, ...forest.openProblems]) visit(root)
  for (const group of projectLinkGroups(project.links)) {
    for (const link of group.links) record(link)
  }
  return results
}
