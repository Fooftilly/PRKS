import { t } from '../../i18n'
import { projectHref } from '../../routing/route-model'
import { projectActionMessage, projectWrite } from './records'
import { releaseProjectDrafts, trackProjectDraft, type ProjectDraftGuard } from './leave'

/** Owning TabContext fields Project intents need. Not a second route model. */
export interface ProjectIntentOwner {
  tabId?: string
  destroyed?: boolean
  isCurrent?: (generation: number) => boolean
  lastResolvedRoute?: { name?: string } | null
  route?: { name?: string } | null
}

export interface ProjectIntents {
  /** The workspace tab that shows the page; a hint for editor recovery, not an identity. */
  readonly paneId: string
  /** Asks for a title, creates the Project, then opens it in this owner. */
  create(): Promise<void>
  /** Confirms, deletes, then sends this owner back to `#/projects`. Answers whether the Project was deleted. */
  remove(projectId: string, title: string): Promise<boolean>
  /** Confirms a destructive step while this owner still shows the Project. */
  confirm(title: string, message: string, confirmLabel: string): Promise<boolean>
  /** Shows a refusal the page has no place for. */
  alert(title: string, err: unknown, fallback: string): Promise<void>
  /** Whether this owner still shows the Project: a dialog that outlives it must not write. */
  owned(): boolean
  /** Guards leaving this owner while `changed` answers true. */
  trackDraft(changed: () => boolean): ProjectDraftGuard
}

function owns(owner: ProjectIntentOwner | null | undefined, generation: number, routeName: string): boolean {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!route && route.name === routeName
}

export async function promptProject(still: () => boolean, navigate: (hash: string) => void): Promise<void> {
  const title = await window.prksPromptTextDialog?.({
    title: t('projects.index.new'),
    message: t('projects.index.titlePrompt'),
    okLabel: t('projects.index.create'),
  })
  if (!title?.trim() || !still()) return
  try {
    const created = await projectWrite((store) => store.createProject({ title: title.trim() }))
    if (still()) navigate(projectHref(created.entity_id))
  } catch (err) {
    const message = t('projects.error.create')
    if (still()) await window.prksAlertDialog?.({ title: message, message: projectActionMessage(err, message) })
  }
}

/**
 * Project intents for one owner and generation. A dialog that outlives the
 * owner does nothing, and a write that finishes late does not navigate a
 * replaced owner.
 */
export function browserProjectIntents(owner: ProjectIntentOwner | null, generation: number): ProjectIntents {
  const navigate = (hash: string, replace = false) => {
    window.prksNavigate?.(hash, { ...(owner?.tabId ? { tabId: owner.tabId } : {}), ...(replace ? { replace } : {}) })
  }

  async function alert(title: string, err: unknown, fallback: string): Promise<void> {
    await window.prksAlertDialog?.({ title, message: projectActionMessage(err, fallback) })
  }

  return {
    paneId: String(owner?.tabId ?? ''),

    async create() {
      const still = () => owns(owner, generation, 'projects')
      await promptProject(still, navigate)
    },

    async remove(projectId, title) {
      const still = () => owns(owner, generation, 'project-detail')
      const confirmed = await this.confirm(
        t('projects.detail.deleteConfirm.title'),
        t('projects.detail.deleteConfirm.message'),
        t('projects.detail.deleteProject'),
      )
      if (!confirmed || !still()) return false
      try {
        await projectWrite((store) => store.deleteProjectRecord('project', projectId, projectId, title))
      } catch (err) {
        if (still()) await alert(t('projects.error.delete'), err, t('projects.error.delete'))
        return false
      }
      if (!still()) return true
      releaseProjectDrafts(owner)
      navigate('#/projects', true)
      return true
    },

    async confirm(title, message, confirmLabel) {
      const confirmDestructive = window.prksConfirmDestructive
      if (typeof confirmDestructive !== 'function') return false
      const confirmed = await confirmDestructive({ title, message, confirmLabel })
      return confirmed && owns(owner, generation, 'project-detail')
    },

    alert,

    owned: () => owns(owner, generation, 'project-detail'),

    trackDraft(changed) {
      return trackProjectDraft(owner, changed)
    },
  }
}
