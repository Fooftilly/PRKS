import { t } from '../../i18n'
import { reactive, type InjectionKey } from 'vue'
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
   * The state of one record's editor, shared by every instance with that key.
   * A refresh that moves the record remounts its editor, and Vue can mount the
   * new instance before it unmounts the old one.
   */
  editorState<T extends object>(key: string, create: () => T): T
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
  const editors = new Map<string, object>()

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
      if (!confirmed) return null
      return run(() => deleteQuestion(current().id, question.id), t('projects.error.delete'))
    },

    async linkRecord(question, role) {
      const projectId = current().id
      const catalogs = await loadPickerCatalogs()
      if (!intents.owned()) return null
      const items = projectPickerItems(catalogs, current(), question ? question.id : null)
      const picked = await pickRecord(pickerTitle(role), items)
      if (!picked || !intents.owned()) return null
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

    editorState<T extends object>(key: string, create: () => T): T {
      let state = editors.get(key)
      if (!state) {
        state = reactive(create())
        editors.set(key, state)
      }
      return state as T
    },
  }
}
