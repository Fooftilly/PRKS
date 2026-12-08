import { t } from '../../i18n'
import { effectScope, reactive, shallowReactive, watch, type InjectionKey } from 'vue'
import type { EditStatus } from '../../components/edit-status'
import type {
  LinkFields,
  LinkRole,
  ProjectDetail,
  ProjectFields,
  ProjectLink,
  ProjectQuestion,
  QuestionFields,
  QuestionKind,
} from '../../api/projects'
import type { ProjectIntents } from './intents'
import type { ProjectDraftGuard } from './leave'
import { projectActionMessage, projectWrite, type ProjectStore } from './records'
import { loadPickerCatalogs, pickerTitle, pickRecord, projectPickerItems } from './picker'
import { linkLabel, movedOrder } from './view'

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

/**
 * Project edits for one painted Project. Each edit is one durable operation:
 * the page shows it at once, and sync sends it when PRKS answers. Editors
 * name the revision they opened on, so the server refuses an edit of a field
 * that changed elsewhere meanwhile, and the page lists the refusal.
 */
export function projectEditing(current: () => ProjectDetail, intents: ProjectIntents): ProjectEditing {
  let moving = false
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

  async function run(
    write: (store: ProjectStore) => Promise<unknown>,
    fallback = t('projects.error.save'),
  ): Promise<EditOutcome> {
    try {
      await projectWrite(write)
      return null
    } catch (err) {
      return { kind: 'error', message: projectActionMessage(err, fallback) }
    }
  }

  return {
    saveProject(fields, baseRevision) {
      const projectId = current().id
      return run((store) => store.saveProjectRecord('project', projectId, projectId, { ...fields }, baseRevision))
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
      return run((store) =>
        store.createProjectQuestion(project.id, {
          statement: statement.trim(),
          kind,
          parent_question_id: parent ? parent.id : null,
        }),
      )
    },

    saveQuestion(question, fields) {
      const projectId = current().id
      return run((store) => store.saveProjectRecord('question', projectId, question.id, { ...fields }, question.revision))
    },

    async moveQuestion(siblings, questionId, step) {
      if (moving) return null
      const project = current()
      const next = movedOrder(siblings, questionId, step)
      const moved = project.questions.find((q) => q.id === questionId)
      if (!next || !moved) return null
      const at = next.indexOf(questionId)
      moving = true
      try {
        // The page lists top-level questions and open problems apart.
        return await run((store) =>
          store.moveProjectQuestion(
            project.id,
            questionId,
            at > 0 ? next[at - 1] : null,
            moved.parent_question_id ? null : moved.kind,
          ),
        )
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
      const outcome = await run(
        (store) => store.deleteProjectRecord('question', project.id, question.id, question.statement),
        t('projects.error.delete'),
      )
      const after: ProjectDetail | null = current()
      // The researcher confirmed losing these drafts.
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
      const shown = picked && stillThere()
      if (!picked || !shown) return null
      // The Project keeps one link per question, role and record.
      const questionId = question ? question.id : null
      const held = shown.links.some(
        (link) =>
          link.question_id === questionId &&
          link.role === role &&
          link.locator === '' &&
          link.target.type === picked.type &&
          link.target.id === picked.id,
      )
      if (held) return null
      return run((store) =>
        store.createProjectLink(
          projectId,
          { target: { type: picked.type, id: picked.id }, question_id: question ? question.id : null, role },
          { label: picked.label },
        ),
      )
    },

    saveLink(link, fields) {
      const projectId = current().id
      return run((store) => store.saveProjectRecord('link', projectId, link.id, { ...fields }, link.revision))
    },

    removeLink(link) {
      const projectId = current().id
      return run(
        (store) => store.deleteProjectRecord('link', projectId, link.id, linkLabel(link)),
        t('projects.error.delete'),
      )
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
