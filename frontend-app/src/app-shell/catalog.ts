import { PEOPLE_ROLES, type PeopleRole } from '../domain/people-roles'
import { isWorkStatus, progressNavigationOrder } from '../domain/work-status'
import { workStatusLabel } from '../domain/labels'
import { t } from '../i18n'
import { progressCanonicalHash } from '../routing/route-model'
import type { PlainMessageKey } from '../i18n'
import type { NavTarget } from './chrome'

export interface NavLinkItem extends NavTarget {
  /** A message key, or a Work status whose label `navLinkLabel` reads. */
  labelKey: PlainMessageKey | null
  icon: string
  /** People role vocabulary. The icon registry owns the glyph. */
  role?: string
}

const PEOPLE_SHORTCUT_LABEL: Record<PeopleRole, PlainMessageKey> = {
  Author: 'shell.nav.roleShortcut.author',
  Editor: 'shell.nav.roleShortcut.editor',
  Reviewer: 'shell.nav.roleShortcut.reviewer',
  Translator: 'shell.nav.roleShortcut.translator',
  Introduction: 'shell.nav.roleShortcut.introduction',
  Foreword: 'shell.nav.roleShortcut.foreword',
  Afterword: 'shell.nav.roleShortcut.afterword',
  Interviewee: 'shell.nav.roleShortcut.interviewee',
  Interviewer: 'shell.nav.roleShortcut.interviewer',
  Recipient: 'shell.nav.roleShortcut.recipient',
}

export const RECENT_LINK: NavLinkItem = { href: '#/recent', labelKey: 'shell.nav.recent', icon: 'clock' }
export const NOTES_LINK: NavLinkItem = { href: '#/notes', labelKey: 'shell.nav.notes', icon: 'notebook-pen' }
export const PROCESSING_LINK: NavLinkItem = {
  href: '#/processing-files',
  labelKey: 'shell.nav.processing',
  icon: 'inbox',
}

export const PROJECTS_LINK: NavLinkItem = { href: '#/projects', labelKey: 'shell.nav.projects', icon: 'telescope' }
export const CONCEPTS_LINK: NavLinkItem = { href: '#/concepts', labelKey: 'shell.nav.concepts', icon: 'network' }
export const POSITIONS_LINK: NavLinkItem = { href: '#/positions', labelKey: 'shell.nav.positions', icon: 'flag' }
export const ARGUMENTS_LINK: NavLinkItem = {
  href: '#/arguments',
  labelKey: 'shell.nav.arguments',
  icon: 'messages-square',
}
export const GRAPH_LINK: NavLinkItem = { href: '#/graph', labelKey: 'shell.nav.graph', icon: 'share-2' }

export const RESEARCH_LINKS: readonly NavLinkItem[] = [
  PROJECTS_LINK,
  CONCEPTS_LINK,
  POSITIONS_LINK,
  ARGUMENTS_LINK,
  GRAPH_LINK,
]

export const FOLDERS_LINK: NavLinkItem = { href: '#/folders', labelKey: 'shell.nav.folders', icon: 'folder' }
export const PEOPLE_INDEX: NavLinkItem = { href: '#/people', labelKey: 'shell.nav.people', icon: 'users' }
export const PLAYLISTS_LINK: NavLinkItem = {
  href: '#/playlists',
  labelKey: 'shell.nav.playlists',
  icon: 'clapperboard',
}
export const TAGS_LINK: NavLinkItem = { href: '#/tags', labelKey: 'shell.nav.tags', icon: 'tags' }
export const PUBLISHERS_LINK: NavLinkItem = {
  href: '#/publishers',
  labelKey: 'shell.nav.publishers',
  icon: 'building-2',
}
export const FILE_TYPES_LINK: NavLinkItem = { href: '#/types', labelKey: 'shell.nav.fileTypes', icon: 'library' }
export const SAVED_VIEWS_LINK: NavLinkItem = { href: '#/views', labelKey: 'shell.nav.savedViews', icon: 'bookmark' }

export const LIBRARY_LINKS: readonly NavLinkItem[] = [
  FOLDERS_LINK,
  NOTES_LINK,
  PEOPLE_INDEX,
  PLAYLISTS_LINK,
  TAGS_LINK,
  PUBLISHERS_LINK,
  FILE_TYPES_LINK,
  SAVED_VIEWS_LINK,
]

/** The rail shows the most used destinations, in the order of the sidebar. */
export const RAIL_LINKS: readonly NavLinkItem[] = [
  RECENT_LINK,
  PROCESSING_LINK,
  PROJECTS_LINK,
  GRAPH_LINK,
  FOLDERS_LINK,
  NOTES_LINK,
  PEOPLE_INDEX,
  TAGS_LINK,
  SAVED_VIEWS_LINK,
]

export const GROUP_LINK: NavLinkItem = { href: '#/people/groups', labelKey: 'shell.nav.groups', icon: 'folders' }

export function peopleRoleLinks(): NavLinkItem[] {
  return PEOPLE_ROLES.map((role) => ({
    href: '#/people/role/' + role,
    labelKey: PEOPLE_SHORTCUT_LABEL[role],
    icon: '',
    role,
  }))
}

export function progressLinks(): NavLinkItem[] {
  return progressNavigationOrder().map((status) => ({
    href: progressCanonicalHash(status),
    labelKey: null,
    icon: '',
    status,
  }))
}

export function allNavTargets(): NavTarget[] {
  return [
    RECENT_LINK,
    ...progressLinks(),
    PROCESSING_LINK,
    ...RESEARCH_LINKS,
    ...LIBRARY_LINKS,
    ...peopleRoleLinks(),
    GROUP_LINK,
  ]
}

export function navLinkLabel(link: NavLinkItem): string {
  if (link.labelKey) return t(link.labelKey)
  return link.status && isWorkStatus(link.status) ? workStatusLabel(link.status) : ''
}
