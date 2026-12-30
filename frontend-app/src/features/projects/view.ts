import { projectHref } from '../../routing/route-model'
import { keyHas, nameFilterKey, nameMatches, nameRank } from '../name-filter'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import { t } from '../../i18n'
import type { BibliographyPart } from '../annotated-bibliography/opening'
import { pageReference } from '../passages/model'
import type {
  LinkRole,
  LinkTargetType,
  ProjectDetail,
  ProjectLink,
  ProjectQuestion,
  ProjectState,
  ProjectSummary,
  QuestionKind,
  QuestionState,
} from '../../api/projects'

const PROJECT_STATE_LABEL = {
  active: 'projects.state.active',
  paused: 'projects.state.paused',
  completed: 'projects.state.completed',
  archived: 'projects.state.archived',
} as const satisfies Record<ProjectState, string>

const QUESTION_STATE_LABEL = {
  open: 'projects.questionState.open',
  partly_answered: 'projects.questionState.partlyAnswered',
  resolved: 'projects.questionState.resolved',
  deferred: 'projects.questionState.deferred',
} as const satisfies Record<QuestionState, string>

const QUESTION_KIND_LABEL = {
  question: 'projects.questionKind.question',
  open_problem: 'projects.questionKind.openProblem',
} as const satisfies Record<QuestionKind, string>

const LINK_ROLE_LABEL = {
  related: 'projects.role.related',
  supports: 'projects.role.supports',
  contrary: 'projects.role.contrary',
  answer: 'projects.role.answer',
} as const satisfies Record<LinkRole, string>

const TARGET_TYPE_LABEL = {
  work: 'projects.target.work',
  person: 'projects.target.person',
  concept: 'projects.target.concept',
  position: 'projects.target.position',
  argument: 'projects.target.argument',
  question: 'projects.target.question',
  passage: 'projects.target.passage',
  note: 'projects.target.note',
} as const satisfies Record<LinkTargetType, string>

export function projectStateLabel(state: ProjectState): string {
  return t(PROJECT_STATE_LABEL[state])
}

export function questionStateLabel(state: QuestionState): string {
  return t(QUESTION_STATE_LABEL[state])
}

export function questionKindLabel(kind: QuestionKind): string {
  return t(QUESTION_KIND_LABEL[kind])
}

export function linkRoleLabel(role: LinkRole): string {
  return t(LINK_ROLE_LABEL[role])
}

export function evidenceLabel(role: LinkRole): string {
  if (role === 'supports') return t('projects.question.supporting')
  if (role === 'contrary') return t('projects.question.contrary')
  if (role === 'answer') return t('projects.question.answers')
  return t('projects.question.related')
}

export function targetTypeLabel(type: LinkTargetType): string {
  return t(TARGET_TYPE_LABEL[type])
}


const TARGET_ROUTES: Record<Exclude<LinkTargetType, 'question' | 'passage'>, string> = {
  work: 'works',
  person: 'people',
  concept: 'concepts',
  position: 'positions',
  argument: 'arguments',
  note: 'notes',
}

/** The name a link's target shows. */
export function linkLabel(link: Pick<ProjectLink, 'target'>): string {
  return link.target.label || t(link.target.type === 'person' ? 'common.unnamedPerson' : 'common.untitled')
}

/** Search the records already loaded on this Project, including the researcher's own note. */
export function matchesProjectLink(link: ProjectLink, query: string): boolean {
  const needle = nameFilterKey(query.trim())
  if (!needle) return true
  return [linkLabel(link), link.target.passage?.work_title].some(name => name && nameMatches(name, query))
    || projectLinkFields(link).some(value => value && keyHas(nameFilterKey(value), needle))
}

export function projectLinkFields(link: ProjectLink) {
  const passage = link.target.passage
  return [
    linkLabel(link), targetTypeLabel(link.target.type), link.locator, link.note,
    link.target.project_title, passage?.work_title, passage?.quote, passage?.page_label_start, passage?.page_label_end,
    passage && pageReference(passage),
  ] as const
}

/** Where a link's target opens. A linked question opens its Project. */
export function linkTargetHref(link: Pick<ProjectLink, 'target'>): string {
  const { type, id, project_id: projectId } = link.target
  if (type === 'question') return projectId ? projectHref(projectId, { kind: 'question', id }) : ''
  if (type === 'passage') {
    const workId = link.target.passage?.work_id
    return workId ? `#/works/${encodeURIComponent(workId)}` : ''
  }
  return `#/${TARGET_ROUTES[type]}/${encodeURIComponent(id)}`
}

/** The counts an index row shows, empty counts left out. */
export function projectSummaryMeta(project: ProjectSummary, query = ''): string[] {
  const meta = [projectStateLabel(project.state)]
  if (project.question_count) {
    meta.push(t('projects.index.questions', { count: project.question_count }))
    if (project.open_question_count) meta.push(t('projects.index.openQuestions', { count: project.open_question_count }))
  }
  if (project.open_problem_count) meta.push(t('projects.index.openProblems', { count: project.open_problem_count }))
  if (project.link_count) meta.push(t('projects.index.links', { count: project.link_count }))
  if (query && !keyHas(nameFilterKey(project.title), nameFilterKey(query))) {
    const excerpt = matchingExcerpt(project.purpose, query)
    if (excerpt) meta.unshift(excerpt)
  }
  return meta
}

export function matchesProject(project: ProjectSummary, query: string): boolean {
  const needle = query && nameFilterKey(query)
  if (!needle) return true
  return [project.title, project.purpose].some((field) => keyHas(nameFilterKey(field), needle))
}

/** Title hits above purpose hits, in directory order within each group. */
export function rankProjects<T extends Pick<ProjectSummary, 'title'>>(projects: T[], query: string): T[] {
  const needle = query && nameFilterKey(query)
  if (!needle) return projects
  const rank = (project: T) => nameRank(nameFilterKey(project.title), needle)
  return projects.sort((a, b) => rank(a) - rank(b))
}

export interface QuestionNode {
  question: ProjectQuestion
  children: QuestionNode[]
  links: ProjectLink[]
}

function byOrder(a: ProjectQuestion, b: ProjectQuestion): number {
  return a.order_index - b.order_index || a.id.localeCompare(b.id)
}

/**
 * The Project's questions as trees, one list per kind. A subquestion stays
 * under its parent whatever its own kind.
 */
export function questionTreeSize(nodes: readonly QuestionNode[]): number {
  return nodes.reduce((size, node) => size + 1 + questionTreeSize(node.children), 0)
}

export function questionForest(project: Pick<ProjectDetail, 'questions' | 'links'>): {
  questions: QuestionNode[]
  openProblems: QuestionNode[]
} {
  const linksOf = new Map<string, ProjectLink[]>()
  for (const link of project.links) {
    if (!link.question_id) continue
    const list = linksOf.get(link.question_id) ?? []
    list.push(link)
    linksOf.set(link.question_id, list)
  }
  const childrenOf = new Map<string | null, ProjectQuestion[]>()
  const ids = new Set(project.questions.map((q) => q.id))
  for (const question of project.questions) {
    const parent = question.parent_question_id && ids.has(question.parent_question_id) ? question.parent_question_id : null
    const list = childrenOf.get(parent) ?? []
    list.push(question)
    childrenOf.set(parent, list)
  }
  const build = (question: ProjectQuestion): QuestionNode => ({
    question,
    children: (childrenOf.get(question.id) ?? []).sort(byOrder).map(build),
    links: linksOf.get(question.id) ?? [],
  })
  const roots = (childrenOf.get(null) ?? []).sort(byOrder).map(build)
  return {
    questions: roots.filter((node) => node.question.kind === 'question'),
    openProblems: roots.filter((node) => node.question.kind === 'open_problem'),
  }
}

/** Project-level links, grouped by target type in a fixed order. */
export function projectLinkGroups(links: readonly ProjectLink[]): { type: LinkTargetType; links: ProjectLink[] }[] {
  const order: LinkTargetType[] = ['work', 'person', 'concept', 'position', 'argument', 'passage', 'note', 'question']
  return order
    .map((type) => ({ type, links: links.filter((link) => !link.question_id && link.target.type === type) }))
    .filter((group) => group.links.length > 0)
}

/** A question's links by role, roles with no links left out. */
export function evidenceGroups(links: readonly ProjectLink[]): { role: LinkRole; links: ProjectLink[] }[] {
  const order: LinkRole[] = ['supports', 'contrary', 'answer', 'related']
  return order
    .map((role) => ({ role, links: links.filter((link) => link.role === role) }))
    .filter((group) => group.links.length > 0)
}

/** The ids of `siblings` with `id` moved one place by `step`, or null at an end. */
export function movedOrder(siblings: readonly string[], id: string, step: -1 | 1): string[] | null {
  const from = siblings.indexOf(id)
  const to = from + step
  if (from < 0 || to < 0 || to >= siblings.length) return null
  const next = [...siblings]
  next.splice(from, 1)
  next.splice(to, 0, id)
  return next
}

type Fields = Record<string, unknown>

/** The fields of `draft` that differ from the copy the editor opened on, and the `kept` fields of a recovered draft. */
export function changedFields<T extends Fields>(
  draft: T,
  opened: T,
  kept: readonly string[] = [],
  keepSaved: Readonly<Record<string, boolean>> = {},
): Partial<T> {
  const changed: Partial<T> = {}
  for (const key of Object.keys(opened) as (keyof T & string)[]) {
    // Only the explicit Save passes this selection. Recovery and leave guards
    // still own the entire draft until the save succeeds or the user cancels.
    if (keepSaved[key]) continue
    if (draft[key] !== opened[key] || kept.includes(key)) changed[key] = draft[key]
  }
  return changed
}

/** `current` with the recovered `changes` typed in; a name the form does not hold is left out. */
export function resumedDraft<T extends Fields>(current: T, changes: Readonly<Record<string, string>>): T {
  const draft: Record<string, unknown> = { ...current }
  for (const key of Object.keys(current)) if (typeof changes[key] === 'string') draft[key] = changes[key]
  return draft as T
}

/**
 * A draft moved onto the copy saved in another place. Fields the researcher did not change take the
 * current value, so the next Save sends only the researcher's own changes.
 */
export function rebasedDraft<T extends Fields>(draft: T, opened: T, current: T, kept: readonly string[] = []): T {
  return { ...current, ...changedFields(draft, opened, kept) }
}

/**
 * The values saved in another place for fields the draft disagrees with: fields both
 * changed, and fields `shown` already lists. The editor shows them so a Save does not replace them unseen.
 */
export function clashedFields<T extends Fields>(
  shown: Partial<T>,
  draft: T,
  opened: T,
  current: T,
  kept: readonly string[] = [],
): Partial<T> {
  const clashed: Partial<T> = {}
  for (const key of Object.keys(opened) as (keyof T & string)[]) {
    const both = (draft[key] !== opened[key] || kept.includes(key)) && current[key] !== opened[key]
    if ((both || key in shown) && draft[key] !== current[key]) clashed[key] = current[key]
  }
  return clashed
}

/**
 * The current values of fields that a recovered draft changed and that also changed since
 * the draft was typed. `opened` holds the values the draft was typed on.
 */
export function resumedClashes<T extends Fields>(
  current: T,
  changes: Readonly<Record<string, string>>,
  opened: Readonly<Record<string, string>>,
): Partial<T> {
  const clashed: Partial<T> = {}
  for (const key of Object.keys(current) as (keyof T & string)[]) {
    if (typeof changes[key] !== 'string' || typeof opened[key] !== 'string') continue
    if (current[key] !== opened[key] && current[key] !== changes[key]) clashed[key] = current[key]
  }
  return clashed
}

/**
 * The fields of the form that a recovered draft changed. The editor counts them as changes
 * whatever the copy holds, until a Save or a Cancel: a copy can come from the cache, which
 * does not show that the text was saved.
 */
export function resumedFields<T extends Fields>(current: T, changes: Readonly<Record<string, string>>): string[] {
  return Object.keys(current).filter((key) => typeof changes[key] === 'string')
}

let editorSeq = 0

/** A DOM id prefix unique in the document. Vue useId() restarts in each route-surface render root, so two panes would share ids. */
export function projectEditorDomId(kind: string): string {
  editorSeq += 1
  return `prks-project-${kind}-${editorSeq}`
}

/** The id of a field's "saved in another place" note while it shows. */
export function elsewhereNoteId(forId: string, value: unknown): string | undefined {
  return value === undefined ? undefined : `${forId}-elsewhere`
}

/** The files that a Project cites: its own first, then those of each question under its text. */
export function projectBibliographyParts(project: Pick<ProjectDetail, 'questions' | 'links'>): BibliographyPart[] {
  const works = (links: readonly ProjectLink[]) => links.flatMap(({ target }) => (target.type === 'work' ? [target.id] : []))
  const under = (nodes: readonly QuestionNode[], level: number): BibliographyPart[] => nodes.flatMap(({ question, links, children }) => {
    const workIds = works(links)
    const below = under(children, level + 1)
    return workIds.length || below.length ? [{ heading: question.statement, level, workIds }, ...below] : []
  })
  const { questions, openProblems } = questionForest(project)
  const own = works(project.links.filter(({ question_id: question }) => !question))
  return [...(own.length ? [{ workIds: own }] : []), ...under([...questions, ...openProblems], 1)]
}
