import { roleLabel } from '../../domain/labels'
import { creators } from '../../domain/people-roles'
import { isWorkStatus } from '../../domain/work-status'
import { formatters, t } from '../../i18n'
import { workCardThumbUrl, workCardTitle, workCardYearPlain } from '../../components/work-card'
import { acceptArgumentDetail } from '../arguments/projection'
import { acceptConceptDetail } from '../concepts/projection'
import { parseRoute } from '../../routing/route-model'
import { similarNames } from '../name-filter'
import { personDetailFromRow } from '../people/projection'
import { plainLine } from './plain'

export type LinkedKind = 'work' | 'person' | 'concept' | 'argument'

/** Where a link in rendered text leads: to one record, or nowhere with the name that was typed. */
export type LinkTarget = { kind: LinkedKind; id: string } | { typed: string }

export const LINK_SELECTOR = 'a.wiki-link-internal, .wiki-link-unresolved'

const SIMILAR = 3

export function linkTarget(link: Element): LinkTarget | null {
  const href = link.getAttribute('href')
  if (href) {
    const route = parseRoute(href)
    if (route.name === 'work') return { kind: 'work', id: route.params.workId }
    if (route.name === 'person') return { kind: 'person', id: route.params.personId }
    if (route.name === 'concept-detail') return { kind: 'concept', id: route.params.conceptId }
    if (route.name === 'argument-detail') return { kind: 'argument', id: route.params.argumentId }
    return route.name === 'search' && route.params.q ? { typed: route.params.q } : null
  }
  const typed = /^\[\[([^|\]]*)/.exec(link.textContent)?.[1] ?? link.textContent
  return { typed: typed.trim() }
}

export interface LinkCardContent {
  /** What kind of record it is, with its year. */
  kicker: string
  title: string
  /** One line under the title: the authors, or the years of a life. */
  credit: string
  text: string
  /** What an Argument responds to, or how many files a Person has. */
  facts: string
  status: string
  thumb: string
}

const words = (value: unknown) => (value == null ? '' : String(value).trim())
const EMPTY = { credit: '', text: '', facts: '', status: '', thumb: '' }

function highlights(annotations: unknown): number {
  try {
    const rows: unknown = typeof annotations === 'string' ? JSON.parse(annotations) : annotations
    if (!Array.isArray(rows)) return 0
    // 9 is a highlight in the PDF engine; adopted ones carry the word.
    return rows.filter((row) => row && (Number(row.type) === 9 || words(row.type).toLowerCase() === 'highlight')).length
  } catch {
    return 0
  }
}

function credit(work: Record<string, unknown>): string {
  const roles = Array.isArray(work.roles) ? work.roles as Record<string, unknown>[] : []
  const names = (rows: Record<string, unknown>[]) => formatters().list(rows
    .map((role) => words(role.credit_name) || `${words(role.first_name)} ${words(role.last_name)}`.trim()).filter(Boolean))
  const author = names(creators(roles, (role) => role?.role_type)) || words(work.author_text)
  if (author) return author
  const editor = names(roles.filter((role) => role?.role_type === 'Editor'))
  return editor && `${editor} (${roleLabel('Editor')})`
}

function workCard(work: Record<string, unknown>): LinkCardContent {
  const count = highlights(work.annotations)
  const status = words(work.status)
  return {
    ...EMPTY,
    kicker: [window.prksDocTypeMeta?.(work.doc_type).label, workCardYearPlain(work)].filter(Boolean).join(' · '),
    title: workCardTitle(work),
    credit: credit(work),
    facts: count ? t('linkCard.highlights', { count }) : '',
    status: isWorkStatus(status) ? status : '',
    thumb: workCardThumbUrl(work),
  }
}

/** The short look at one record, or null when its data cannot be read. */
export function linkCardContent(kind: LinkedKind, record: Record<string, unknown>): LinkCardContent | null {
  if (kind === 'work') return workCard(record)
  if (kind === 'person') {
    const person = personDetailFromRow(record)
    return person && {
      ...EMPTY,
      kicker: t('linkCard.person'),
      title: `${person.firstName} ${person.lastName}`.trim(),
      credit: person.lifespan,
      text: plainLine(person.about),
      facts: t('linkCard.files', { count: new Set(person.works.map((work) => work.id)).size }),
    }
  }
  if (kind === 'concept') {
    const concept = acceptConceptDetail(record)
    return concept && { ...EMPTY, kicker: t('linkCard.concept'), title: concept.name, text: plainLine(concept.description) }
  }
  const argument = acceptArgumentDetail(record)
  const targets = argument?.targets.map((target) => target.name).filter(Boolean) ?? []
  return argument && {
    ...EMPTY,
    kicker: t(argument.kind === 'stance' ? 'arguments.kind.stance' : 'arguments.kind.argument'),
    title: argument.name,
    text: plainLine(argument.main_text),
    facts: targets.length ? t('linkCard.respondsTo', { names: formatters().list(targets) }) : '',
  }
}

export interface SimilarRecord {
  href: string
  name: string
}

interface NamesOfNote {
  titles?: Map<string, string[]>
  names: Map<string, string>
}

/** Files and people that a link which leads to no single record may mean, from the lists the open note already has. */
export function similarRecords(link: Element, typed: string): SimilarRecord[] {
  const note = window.prksContextFromElement?.(link)
  const works = note?.getResource?.('wikiWorkMap') as NamesOfNote | null | undefined
  const people = note?.getResource?.('wikiPersonMap') as NamesOfNote | null | undefined
  const rows = [
    ...Array.from(works?.names ?? [], ([id, name]) => ({ href: `#/works/${encodeURIComponent(id)}`, name })),
    ...Array.from(people?.names ?? [], ([id, name]) => ({ href: `#/people/${encodeURIComponent(id)}`, name })),
  ]
  return similarNames(rows, typed, (row) => [row.name]).slice(0, SIMILAR)
}
