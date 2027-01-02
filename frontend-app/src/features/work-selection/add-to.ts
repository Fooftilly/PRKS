import type { ProjectSummary } from '../../api/projects'
import { parseServerInstant } from '../../domain/server-time'
import { formatters, t } from '../../i18n'
import { projectHref } from '../../routing/route-model'
import { lookOf, type Look } from '../looks/looks'
import { sitesRead } from '../player-sites/video-work'
import { linkWorks, pickPlace, type LinkedWork, type ProjectPlace } from '../projects/add-to-project'
import { ProjectCatalogUnavailable, projectActionMessage, projectRecords, projectWrite } from '../projects/records'
import type { ChangeStep } from '../undo/families'
import { showChange, showMessage } from '../undo/undo'
import { filesText, selection } from './selection'

interface Playlist {
  readonly id: string
  readonly title: string
  readonly changed: Date | null
}

export interface Places {
  readonly projects: readonly ProjectSummary[]
  readonly playlists: readonly Playlist[]
}

export interface RecentPlace {
  readonly type: 'project' | 'playlist'
  readonly id: string
  readonly title: string
  readonly changed: Date | null
  /** A Playlist has none. */
  readonly look?: Look
}

export interface ChosenFile extends LinkedWork {
  readonly video: boolean
}

const RECENT = 4

/** What this device knows is enough: a list that cannot be read is left out. */
export async function readPlaces(records = projectRecords()): Promise<Places> {
  const [projects, playlists] = await Promise.all([
    records.list().catch((error: unknown) => error instanceof ProjectCatalogUnavailable ? error.known : []),
    Promise.resolve(window.fetchPlaylists?.()).catch(() => null),
    sitesRead(),
  ])
  return {
    projects,
    playlists: (playlists ?? []).map((row) => ({
      id: row.id, title: row.title || t('common.untitled'), changed: parseServerInstant(row.updated_at),
    })),
  }
}

/** The Projects and Playlists that changed last. A closed Project is still in the search. */
export function recentPlaces({ projects, playlists }: Places): RecentPlace[] {
  return [
    ...projects.filter(({ state }) => state === 'active' || state === 'paused')
      .map((project) => ({
        type: 'project' as const, id: project.id, title: project.title, changed: parseServerInstant(project.updated_at), look: lookOf(project),
      })),
    ...playlists.map((row) => ({ type: 'playlist' as const, ...row })),
  ].sort((a, b) => (b.changed?.getTime() ?? 0) - (a.changed?.getTime() ?? 0)).slice(0, RECENT)
}

export function chosenFiles(): ChosenFile[] {
  const known = window.prksWorkSelectionFiles?.()
  return selection.value.ids.map((id) => {
    const file = known?.get(id)
    return { id, title: file?.title ?? id, video: file?.video ?? false }
  })
}

/** `files` without those that left the selection of `session` meanwhile, as when a search is run again. */
export function stillChosen(files: readonly ChosenFile[], session = selection.value.session): readonly ChosenFile[] {
  const { value } = selection
  return value.session === session ? files.filter(({ id }) => value.ids.includes(id)) : files
}

/** What a Playlist takes of these files, said before they are added. */
export function playlistFit(files: readonly ChosenFile[]): string {
  const videos = files.filter(({ video }) => video).length
  if (!videos) return t('bulk.addTo.onlyVideos')
  return videos < files.length ? t('bulk.addTo.someVideos', { count: videos, files: filesText(files.length) }) : ''
}

export function placeDetail(place: RecentPlace, files: readonly ChosenFile[]): string {
  const kind = t(place.type === 'project' ? 'bulk.addTo.project' : 'bulk.addTo.playlist')
  const fit = place.type === 'playlist' ? playlistFit(files) : ''
  const changed = fit || !place.changed ? '' : t('bulk.addTo.changed', { time: formatters().relativeTime(place.changed) })
  return [kind, fit || changed].filter(Boolean).join(' · ')
}

/** Ends Select mode, unless the user has left the selection of `session` since. */
function leaveSelection(session: number): boolean {
  if (!selection.value.active || selection.value.session !== session) return false
  window.prksWorkSelectionExit?.()
  return true
}

/** The change is saved: Select mode ends, and the message says what happened. */
function finish(session: number, target: string, steps: readonly ChangeStep[], held: number): void {
  leaveSelection(session)
  if (!steps.length) {
    showMessage(t('bulk.addTo.allThere', { target }))
    return
  }
  const added = t('bulk.addTo.added', { count: steps.length, target })
  showChange({ text: held ? t('bulk.addTo.addedSome', { added, held: t('bulk.addTo.held', { count: held }) }) : added, target, steps })
}

async function failed(error: unknown): Promise<void> {
  await window.prksAlertDialog?.({ title: t('bulk.addTo.title'), message: projectActionMessage(error, t('bulk.addTo.failed')) })
}

export async function addToProject(
  place: ProjectPlace, chosen: readonly ChosenFile[], session = selection.value.session,
): Promise<void> {
  const files = stillChosen(chosen, session)
  if (!files.length) return
  try {
    const steps = await linkWorks(place, files)
    finish(session, place.label, steps, files.length - steps.length)
  } catch (error) {
    await failed(error)
  }
}

export async function addToPlaylist(
  id: string, title: string, files: readonly ChosenFile[], session = selection.value.session,
): Promise<void> {
  const videos = stillChosen(files, session).filter(({ video }) => video)
  if (!videos.length) return
  const steps: ChangeStep[] = []
  let problem = ''
  let held = 0
  for (const { id: work } of videos) {
    try {
      const step = await window.prksMoveWorkToPlaylist?.(work, id, null, undefined, title)
      if (step && step.before !== step.after) steps.push(step)
      else held += 1
    } catch (error) {
      problem = error instanceof Error && error.message ? error.message : t('bulk.addTo.failed')
      break
    }
  }
  if (steps.length || !problem) finish(session, title, steps, held)
  if (problem) await window.prksAlertDialog?.({ title: t('bulk.addTo.title'), message: problem })
}

export async function addElsewhere(places: Places, files: readonly ChosenFile[]): Promise<void> {
  const { session } = selection.value
  const picked = await pickPlace(
    t('bulk.addTo.heading', { files: filesText(files.length) }), '', places.projects,
    playlistFit(files) === t('bulk.addTo.onlyVideos') ? [] : places.playlists.map(({ id, title }) => ({
      id, label: title, pickType: 'playlist', kind: [t('bulk.addTo.playlist'), playlistFit(files)].filter(Boolean).join(' · '),
    })),
  )
  if (!picked) return
  if (picked.pickType === 'playlist') await addToPlaylist(picked.id, picked.label, files, session)
  else await addToProject(picked, files, session)
}

export async function addToNewProject(chosen: readonly ChosenFile[]): Promise<void> {
  const { session } = selection.value
  const title = (await window.prksPromptTextDialog?.({
    title: t('bulk.addTo.newProject'), requiredField: t('common.field.title'), okLabel: t('projects.index.create'),
  }))?.trim()
  if (!title) return
  const files = stillChosen(chosen, session)
  if (!files.length) return
  try {
    const { entity_id: id } = await projectWrite((store) => store.createProject({ title }))
    // The page of the new Project shows what it got, also when the links could not be saved.
    const problem = await linkWorks({ id, label: title, questionId: null, role: 'related' }, files).then(() => null, (error: unknown) => ({ error }))
    if (leaveSelection(session)) window.prksNavigate?.(projectHref(id))
    if (problem) await failed(problem.error)
    else showMessage(t('bulk.addTo.created', { count: files.length, target: title }))
  } catch (error) {
    await failed(error)
  }
}
