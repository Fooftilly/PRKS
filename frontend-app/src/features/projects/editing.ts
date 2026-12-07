import { t } from '../../i18n'
import { effectScope, reactive, shallowReactive, watch, type InjectionKey } from 'vue'
import type { EditStatus } from '../../components/edit-status'
import { newRequestId } from '../../api/request-id'
import {
  addLink,
  createQuestion,
  deleteLink,
  deleteQuestion,
  reorderQuestions,
  updateLink,
  updateProject,
  updateQuestion,
  type LinkFields,
  type LinkRole,
  type ProjectDetail,
  type ProjectFields,
  type ProjectLink,
  type ProjectQuestion,
  type QuestionFields,
  type QuestionKind,
} from '../../api/projects'
import type { ProjectIntents } from './intents'
import type { ProjectDraftGuard } from './leave'
import { isRevisionConflict, ProjectOfflineRefusal, projectActionMessage, projectWrite, type ProjectReadMarks } from './records'
import { loadPickerCatalogs, pickerTitle, pickRecord, projectPickerItems } from './picker'
import { movedOrder } from './view'

/** `null` when the write landed; otherwise what the editor shows. */
export type EditOutcome = EditStatus | null

export interface ProjectEditing {
  /** `fields` are the changed fields only; `baseRevision` is the revision the editor opened on. */
  saveProject(fields: ProjectFields, baseRevision: number): Promise<EditOutcome>
  addQuestion(kind: QuestionKind, parent: ProjectQuestion | null): Promise<EditOutcome>
  /** `question` is the copy the editor opened on: its revision is the base. `fields` are the changed ones. */
  saveQuestion(question: ProjectQuestion, fields: QuestionFields): Promise<EditOutcome>
  moveQuestion(siblings: readonly string[], questionId: string, step: -1 | 1): Promise<EditOutcome>
  deleteQuestion(question: ProjectQuestion): Promise<EditOutcome>
  /** Opens the research picker and links the chosen record to the Project or `question`. */
  linkRecord(question: ProjectQuestion | null, role: LinkRole): Promise<EditOutcome>
  /** `link` is the copy the editor opened on: its revision is the base. `fields` are the changed ones. */
  saveLink(link: ProjectLink, fields: LinkFields): Promise<EditOutcome>
  removeLink(link: ProjectLink): Promise<EditOutcome>
  /** Guards leaving the Project while `changed` answers true. */
  trackDraft(changed: () => boolean): ProjectDraftGuard
  /**
   * The state of one record's editor, shared by every instance of that record.
   * A refresh that moves the record remounts its editor, and Vue can mount the
   * new instance before it unmounts the old one. The page keeps the state and
   * its leave guard, so a draft outlives a merge or delete that removes the record.
   */
  recordEditor<T extends { open: boolean; busy: boolean }>(record: EditedRecord, spec: RecordEditorSpec<T>): T
  /** Whether the record's editor is open; it stays readable while no instance is mounted. */
  isOpen(record: EditedRecord): boolean
  /** Dirty drafts whose record is no longer in the Project. */
  strandedDrafts(): StrandedDraft[]
  /** Drops a stranded draft and its leave guard. */
  discardStranded(key: string): void
  /** Releases every leave guard; the page is gone. */
  close(): void
}

export interface EditedRecord {
  /** `project` is the overview editor of the Project itself. */
  kind: 'project' | 'link' | 'question'
  id: string
}

export interface RecordEditorSpec<T> {
  create(): T
  /** Whether a leave would lose the draft. */
  dirty(state: T): boolean
  /** What a stranded draft shows: the record's name and the draft's text fields. */
  describe(state: T): { title: string; fields: { label: string; value: string }[] }
}

export interface StrandedDraft extends EditedRecord {
  key: string
  title: string
  fields: { label: string; value: string }[]
}

interface Tracked {
  record: EditedRecord
  state: { open: boolean; busy: boolean }
  dirty(): boolean
  describe(): { title: string; fields: { label: string; value: string }[] }
  guard: ProjectDraftGuard
}

export const projectEditingKey: InjectionKey<ProjectEditing> = Symbol('prks-project-editing')

function refused(err: unknown, fallback: string): EditStatus {
  if (isRevisionConflict(err)) return { kind: 'conflict', message: () => t('projects.error.conflict') }
  if (err instanceof ProjectOfflineRefusal) return { kind: 'error', message: err.message }
  return { kind: 'error', message: projectActionMessage(err, fallback) }
}

/**
 * Project edits for one painted Project. A write refreshes the Project through
 * the invalidation that follows it. Editors send the revision they opened on,
 * so a change saved elsewhere meanwhile answers a conflict.
 */
export function projectEditing(
  current: () => ProjectDetail,
  reads: ProjectReadMarks,
  intents: ProjectIntents,
): ProjectEditing {
  // A move is computed from the painted order. A sent move may have landed even when its answer was lost,
  // so the next one waits for a read that was sent after this one settled.
  let moving = false
  let lastMoveSettledAt = -1
  const editors = shallowReactive(new Map<string, Tracked>())
  // Editors register from their own setup; their guard watchers must outlive that component.
  const scope = effectScope(true)

  function present(record: EditedRecord): boolean {
    const project: ProjectDetail | null = current()
    if (!project) return false
    if (record.kind === 'project') return project.id === record.id
    return record.kind === 'link'
      ? project.links.some((link) => link.id === record.id)
      : project.questions.some((question) => question.id === record.id)
  }

  /** Editor keys of a question, its subquestions and their links. */
  function deletedWith(project: ProjectDetail, questionId: string): string[] {
    const ids = new Set([questionId])
    for (let grew = true; grew; ) {
      grew = false
      for (const q of project.questions) {
        if (q.parent_question_id && ids.has(q.parent_question_id) && !ids.has(q.id)) {
          ids.add(q.id)
          grew = true
        }
      }
    }
    const links = project.links.filter((link) => link.question_id && ids.has(link.question_id))
    return [...[...ids].map((id) => `question:${id}`), ...links.map((link) => `link:${link.id}`)]
  }

  function editedRecordIn(project: ProjectDetail, key: string): boolean {
    const id = key.slice(key.indexOf(':') + 1)
    return key.startsWith('link:') ? project.links.some((link) => link.id === id) : project.questions.some((q) => q.id === id)
  }

  function forget(key: string): void {
    const tracked = editors.get(key)
    if (!tracked) return
    editors.delete(key)
    tracked.guard.release()
  }

  async function run(write: () => Promise<unknown>, fallback = t('projects.error.save')): Promise<EditOutcome> {
    try {
      await projectWrite(write)
      return null
    } catch (err) {
      return refused(err, fallback)
    }
  }

  return {
    saveProject(fields, baseRevision) {
      const projectId = current().id
      return run(() => updateProject(projectId, fields, baseRevision))
    },

    async addQuestion(kind, parent) {
      const project = current()
      const statement = await window.prksPromptTextDialog?.({
        title: parent
          ? t('projects.question.addSubquestion')
          : kind === 'open_problem'
            ? t('projects.detail.addOpenProblem')
            : t('projects.detail.addQuestion'),
        message: parent
          ? t('projects.question.subquestionPrompt')
          : kind === 'open_problem'
            ? t('projects.question.openProblemPrompt')
            : t('projects.question.statementPrompt'),
        okLabel: t('projects.index.create'),
      })
      if (!statement || !statement.trim() || !intents.owned()) return null
      const key = newRequestId()
      return run(() =>
        createQuestion(
          project.id,
          { statement: statement.trim(), kind, parent_question_id: parent ? parent.id : null },
          key,
        ),
      )
    },

    saveQuestion(question, fields) {
      return run(() => updateQuestion(current().id, question.id, fields, question.revision))
    },

    async moveQuestion(siblings, questionId, step) {
      if (moving) return null
      if (reads.landed() <= lastMoveSettledAt) return { kind: 'error', message: () => t('projects.detail.refreshError') }
      const project = current()
      const next = movedOrder(siblings, questionId, step)
      const moved = project.questions.find((q) => q.id === questionId)
      if (!next || !moved) return null
      moving = true
      try {
        return await run(async () => {
          try {
            // The page lists top-level questions and open problems apart.
            const parentId = moved.parent_question_id
            return await reorderQuestions(project.id, { parentId, kind: parentId ? null : moved.kind }, next, siblings)
          } finally {
            lastMoveSettledAt = reads.started()
          }
        })
      } finally {
        moving = false
      }
    },

    async deleteQuestion(question) {
      const confirmed = await intents.confirm(
        t('projects.question.deleteConfirm.title'),
        t('projects.question.deleteConfirm.message'),
        t('common.action.delete'),
      )
      // A read during the dialog may have found the Project gone.
      const project: ProjectDetail | null = current()
      if (!confirmed || !project) return null
      const confirmedLoss = deletedWith(project, question.id)
      let after = null as ProjectDetail | null
      const outcome = await run(async () => {
        after = await deleteQuestion(project.id, question.id)
      }, t('projects.error.delete'))
      // The researcher confirmed losing these drafts. Their editors stay tracked: a failed refresh still paints the rows.
      if (!outcome && after) {
        for (const key of confirmedLoss) {
          const tracked = editors.get(key)
          if (tracked && !editedRecordIn(after, key)) tracked.state.open = false
        }
      }
      return outcome
    },

    async linkRecord(question, role) {
      const projectId = current().id
      // A read during an await may find the Project or the question gone.
      const stillThere = (): ProjectDetail | null => {
        const project: ProjectDetail | null = current()
        if (!intents.owned() || project?.id !== projectId) return null
        return question && !project.questions.some((q) => q.id === question.id) ? null : project
      }
      const catalogs = await loadPickerCatalogs()
      const project = stillThere()
      if (!project) return null
      const items = projectPickerItems(catalogs, project, question ? question.id : null)
      const picked = await pickRecord(pickerTitle(role), items)
      if (!picked || !stillThere()) return null
      return run(() =>
        addLink(projectId, { target: picked, question_id: question ? question.id : null, role }),
      )
    },

    saveLink(link, fields) {
      return run(() => updateLink(current().id, link.id, fields, link.revision))
    },

    removeLink(link) {
      return run(() => deleteLink(current().id, link.id), t('projects.error.delete'))
    },

    trackDraft(changed) {
      return intents.trackDraft(changed)
    },

    recordEditor<T extends { open: boolean; busy: boolean }>(record: EditedRecord, spec: RecordEditorSpec<T>): T {
      const key = `${record.kind}:${record.id}`
      const known = editors.get(key)
      if (known) return known.state as T
      const state = reactive(spec.create()) as T
      const dirty = () => spec.dirty(state)
      const guard = intents.trackDraft(dirty)
      editors.set(key, { record, state, dirty, describe: () => spec.describe(state), guard })
      scope.run(() => watch(dirty, () => guard.sync()))
      return state
    },

    isOpen(record) {
      return editors.get(`${record.kind}:${record.id}`)?.state.open ?? false
    },

    strandedDrafts() {
      const stranded: StrandedDraft[] = []
      for (const [key, tracked] of editors) {
        // A write of the editor itself, such as its own Remove, is still in flight.
        if (tracked.state.busy || !tracked.dirty() || present(tracked.record)) continue
        stranded.push({ key, ...tracked.record, ...tracked.describe() })
      }
      return stranded
    },

    discardStranded: forget,

    close() {
      scope.stop()
      for (const tracked of editors.values()) tracked.guard.release()
      editors.clear()
    },
  }
}
