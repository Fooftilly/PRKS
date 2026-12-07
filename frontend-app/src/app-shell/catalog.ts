import { PEOPLE_ROLES, type PeopleRole } from '../domain/people-roles'
import { WORK_STATUSES, isWorkStatus, type WorkStatus } from '../domain/work-status'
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

/**
 * Sidebar lists the domain statuses with the last two swapped.
 * `WORK_STATUSES` ends Completed, Paused; the sidebar lists Paused, then Completed.
 */
function sidebarProgressOrder(): readonly WorkStatus[] {
  const earlier = WORK_STATUSES.slice(0, -2)
  const beforeLast = WORK_STATUSES[WORK_STATUSES.length - 2]
  const last = WORK_STATUSES[WORK_STATUSES.length - 1]
  return [...earlier, last, beforeLast]
}

const PEOPLE_SHORTCUT_LABEL: Record<PeopleRole, PlainMessageKey> = {
  Author: 'shell.nav.roleShortcut.author',
  Editor: 'shell.nav.roleShortcut.editor',
  Reviewer: 'shell.nav.roleShortcut.reviewer',
  Translator: 'shell.nav.roleShortcut.translator',
  Introduction: 'shell.nav.roleShortcut.introduction',
  Foreword: 'shell.nav.roleShortcut.foreword',
  Afterword: 'shell.nav.roleShortcut.afterword',
}

export const LIBRARY_LINKS: readonly NavLinkItem[] = [
  { href: '#/folders', labelKey: 'shell.nav.folders', icon: 'folder' },
  { href: '#/recent', labelKey: 'shell.nav.recent', icon: 'clock' },
  { href: '#/views', labelKey: 'shell.nav.savedViews', icon: 'bookmark' },
  { href: '#/types', labelKey: 'shell.nav.fileTypes', icon: 'library' },
  { href: '#/playlists', labelKey: 'shell.nav.playlists', icon: 'clapperboard' },
]

export const RESEARCH_LINKS: readonly NavLinkItem[] = [
  { href: '#/concepts', labelKey: 'shell.nav.concepts', icon: 'network' },
  { href: '#/positions', labelKey: 'shell.nav.positions', icon: 'flag' },
  { href: '#/arguments', labelKey: 'shell.nav.arguments', icon: 'messages-square' },
  { href: '#/graph', labelKey: 'shell.nav.graph', icon: 'share-2' },
]

export const ORGANIZE_LINKS: readonly NavLinkItem[] = [
  { href: '#/tags', labelKey: 'shell.nav.tags', icon: 'tags' },
  { href: '#/publishers', labelKey: 'shell.nav.publishers', icon: 'building-2' },
]

export const PROCESSING_LINK: NavLinkItem = {
  href: '#/processing-files',
  labelKey: 'shell.nav.processing',
  icon: 'inbox',
}

export const PROJECTS_LINK: NavLinkItem = { href: '#/projects', labelKey: 'shell.nav.projects', icon: 'telescope' }

export const PEOPLE_INDEX: NavLinkItem = { href: '#/people', labelKey: 'shell.nav.people', icon: 'users' }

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
  return sidebarProgressOrder().map((status) => ({
    href: progressCanonicalHash(status),
    labelKey: null,
    icon: '',
    status,
  }))
}

export function allNavTargets(): NavTarget[] {
  return [
    ...LIBRARY_LINKS,
    PROJECTS_LINK,
    PEOPLE_INDEX,
    ...peopleRoleLinks(),
    GROUP_LINK,
    ...RESEARCH_LINKS,
    ...ORGANIZE_LINKS,
    ...progressLinks(),
    PROCESSING_LINK,
  ]
}

export function navLinkLabel(link: NavLinkItem): string {
  if (link.labelKey) return t(link.labelKey)
  return link.status && isWorkStatus(link.status) ? workStatusLabel(link.status) : ''
}
