import { t } from '../../i18n'
import { effectScope, getCurrentScope, nextTick, onScopeDispose, reactive, shallowReactive, watch, type InjectionKey } from 'vue'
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
import { projectDrafts, type DraftSubject, type RecoveredDraft } from './drafts'
import type { ProjectIntents } from './intents'
import type { ProjectDraftGuard } from './leave'
import {
  projectActionMessage,
  projectOperations,
  projectServerRead,
  projectWrite,
  refreshProjectOperations,
  type ProjectStore,
} from './records'
import { loadPickerCatalogs, pickerTitle, pickRecord, projectPickerItems, workPassageItems } from './picker'
import { readWorkPassages } from '../passages/records'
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
  /** Unsaved text an earlier page of this browser left for this Project. */
  recoveredDrafts(): readonly RecoveredDraft[]
  /** Whether `draft` can open its editor again: its record is here and no editor of it is open. */
  canResume(draft: RecoveredDraft): boolean
  /** Opens the record's editor on the recovered text. */
  resumeDraft(draft: RecoveredDraft): Promise<void>
  discardRecovered(draft: RecoveredDraft): Promise<void>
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
  /** The record's name and every field of the draft as the form shows it; `choice` marks a picked value. */
  describe(state: T): { title: string; fields: { name: string; label: string; value: string; choice?: boolean }[] }
  /** The fields the draft changed, by name. */
  changes(state: T): Record<string, string>
  /** The revision the editor opened on. */
  baseRevision(state: T): number
  /** The fields of the copy the editor opened on, by name. */
  opened(state: T): Record<string, string>
  /** Opens the editor on the current record with `changes` typed in; `opened` holds the values they were typed on. */
  resume(state: T, changes: Record<string, string>, opened: Record<string, string>): void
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
  describe(): { title: string; fields: { name: string; label: string; value: string; choice?: boolean }[] }
  /** Set by each instance that registers: it reads the record that instance shows. Null while no instance is mounted. */
  resume: ((changes: Record<string, string>, opened: Record<string, string>) => void) | null
  guard: ProjectDraftGuard
}

/** The field of each record whose editor removes surrounding white space before a Save. */
const TRIMMED_BY_EDITOR: Record<DraftSubject['kind'], string> = { project: 'title', question: 'statement', link: 'locator' }

export const projectEditingKey: InjectionKey<ProjectEditing> = Symbol('prks-project-editing')

/**
 * Project edits for one painted Project. Each edit is one durable operation:
 * the page shows it at once, and sync sends it when PRKS answers. Editors
 * name the revision they opened on, so the server refuses an edit of a field
 * that changed elsewhere meanwhile, and the page lists the refusal.
 */
export function projectEditing(projectId: string, current: () => ProjectDetail, intents: ProjectIntents): ProjectEditing {
  let moving = false
  const editors = shallowReactive(new Map<string, Tracked>())
  const drafts = projectDrafts(projectId, intents.paneId)
  /** Recovered text waiting for its editor to mount. */
  const resuming = shallowReactive(new Map<string, Pick<RecoveredDraft, 'changes' | 'opened'>>())
  /** Editor keys of records whose removal is being queued: their recovered text stays for copy. */
  const removing = shallowReactive(new Map<string, number>())
  void drafts.load()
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

  async function whileRemoving<T>(keys: readonly string[], write: () => Promise<T>): Promise<T> {
    keys.forEach((key) => removing.set(key, (removing.get(key) ?? 0) + 1))
    try {
      return await write()
    } finally {
      for (const key of keys) {
        const left = (removing.get(key) ?? 1) - 1
        if (left) removing.set(key, left)
        else removing.delete(key)
      }
    }
  }

  function editedRecordIn(project: ProjectDetail, key: string): boolean {
    const id = key.slice(key.indexOf(':') + 1)
    return key.startsWith('link:') ? project.links.some((link) => link.id === id) : project.questions.some((q) => q.id === id)
  }

  /** What the durable queue would store for a typed field; null when it would refuse it or cannot say. */
  function storedReading(kind: DraftSubject['kind'], name: string, typed: string): string | null {
    const store = window.prksSync?.store as Partial<ProjectStore> | undefined
    const sent = TRIMMED_BY_EDITOR[kind] === name ? typed.trim() : typed
    return typeof store?.projectFieldReading === 'function' ? store.projectFieldReading(kind, name, sent) : null
  }

  /** Whether an operation that still awaits the server sets every changed field of the draft to its value. */
  function queuedSave(draft: RecoveredDraft, readings: Record<string, string>): boolean {
    const type = { project: 'project', question: 'project-question', link: 'project-link' }[draft.record.kind]
    return projectOperations().value.some((op) => {
      if (op.entity_type !== type || op.entity_id !== draft.record.id) return false
      if (op.status === 'acknowledged' || op.status === 'conflict') return false
      const fields = op.payload?.fields
      if (!fields || typeof fields !== 'object') return false
      return Object.entries(readings).every(([name, reading]) => (fields as Record<string, unknown>)[name] === reading)
    })
  }

  function recordOf(project: ProjectDetail, { kind, id }: DraftSubject): Record<string, unknown> | undefined {
    const record =
      kind === 'project'
        ? project.id === id
          ? project
          : undefined
        : kind === 'link'
          ? project.links.find((link) => link.id === id)
          : project.questions.find((question) => question.id === id)
    return record as Record<string, unknown> | undefined
  }

  /**
   * Whether the draft holds nothing to save. The proof is a queued operation
   * with its values, or the server's own answer with them while no queued
   * operation changes them. A cached copy proves nothing on any revision: the
   * draft can reverse a queued change that the server then refused.
   */
  function alreadySaved(draft: RecoveredDraft): boolean {
    const project: ProjectDetail | null = current()
    // Records of an earlier Library are not these records.
    if (!project || draft.baseRevision === null || draft.reviewOnly) return false
    const names = Object.keys(draft.changes)
    if (!names.length) return false
    const readings: Record<string, string> = {}
    for (const name of names) {
      const reading = storedReading(draft.record.kind, name, draft.changes[name])
      if (reading === null) return false
      readings[name] = reading
    }
    if (queuedSave(draft, readings)) return true
    const answered = projectServerRead(projectId)
    const holds = (record: Record<string, unknown> | undefined) => !!record && names.every((name) => record[name] === readings[name])
    const read = answered ? recordOf(answered, draft.record) : undefined
    // An answer older than the draft is not the record the draft was typed on.
    if (!read || (read.revision as number) < draft.baseRevision) return false
    return holds(read) && holds(recordOf(project, draft.record))
  }
  /** Drafts whose proof is being confirmed, or was acted on once. */
  const dropping = new Set<string>()

  async function dropSaved(draft: RecoveredDraft): Promise<void> {
    if (dropping.has(draft.draftId)) return
    dropping.add(draft.draftId)
    let listed: RecoveredDraft | undefined
    try {
      // The queue as this page last read it proves nothing: a new page has not read it, and another tab can have replaced a waiting Save.
      if (!(await refreshProjectOperations())) return
      await nextTick()
      // A listing meanwhile made new objects for the same stored drafts.
      const { generation, status } = draft.source
      listed = drafts.recovered.value.find(
        (other) => other.draftId === draft.draftId && other.source.generation === generation && other.source.status === status,
      )
      if (listed && !alreadySaved(listed)) listed = undefined
    } finally {
      // A Discard that storage refuses lists the draft again: it is not tried twice.
      if (!listed) dropping.delete(draft.draftId)
    }
    if (listed) await drafts.discard(listed)
  }
  scope.run(() =>
    watch([() => drafts.recovered.value, current, () => projectOperations().value, () => projectServerRead(projectId)], ([recovered]) => {
      for (const draft of recovered) if (alreadySaved(draft)) void dropSaved(draft)
    }),
  )

  function forget(key: string): void {
    const tracked = editors.get(key)
    if (!tracked) return
    editors.delete(key)
    tracked.guard.release()
    drafts.hold(key, null)
  }

  const saving = new Set<string>()

  /** A Save of the editor `key`. Its draft stays stored until the queue holds the change, also when the page closes first. */
  async function save(key: string, write: (store: ProjectStore) => Promise<unknown>): Promise<EditOutcome> {
    saving.add(key)
    try {
      const outcome = await run(write)
      drafts.settle(key, outcome === null)
      return outcome
    } finally {
      saving.delete(key)
    }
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
      return save(`project:${projectId}`, (store) =>
        store.saveProjectRecord('project', projectId, projectId, { ...fields }, baseRevision),
      )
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
      return save(`question:${question.id}`, (store) =>
        store.saveProjectRecord('question', projectId, question.id, { ...fields }, question.revision),
      )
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
      const outcome = await whileRemoving(confirmedLoss, () =>
        run(
          (store) => store.deleteProjectRecord('question', project.id, question.id, question.statement),
          t('projects.error.delete'),
        ),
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
      for (const item of items) {
        if (item.pickType === 'work') item.kind = t('projects.link.wholeWork')
      }
      const picked = await pickRecord(pickerTitle(role), items, {
        type: 'work',
        label: t('projects.choosePassage'),
        context: question?.statement,
        async load(work, select) {
          const passages = await readWorkPassages(work.id)
          if (!stillThere() || !passages.queueRead || (passages.unread && !passages.rows.length)) {
            throw new Error('Passages unavailable')
          }
          // A pending capture can be linked even when its server list is unavailable.
          const rows = workPassageItems(work.label, passages.rows).map((item) => ({
            label: [item.label, item.kind].filter(Boolean).join(' · '),
            detail: item.passage?.quote === item.label ? undefined : item.passage?.quote,
            actions: [{ label: t('projects.linkPassage'), select: () => select(item) }],
          }))
          return { rows, notice: passages.unread ? t('passages.unread') : undefined }
        },
      })
      const shown = picked && stillThere()
      if (!picked || !shown) return null
      // The Project keeps one link per question, role and record.
      const questionId = question ? question.id : null
      const held = shown.links.some(
        (link) =>
          link.question_id === questionId &&
          link.role === role &&
          link.locator === '' &&
          link.target.type === picked.pickType &&
          link.target.id === picked.id,
      )
      if (held) return null
      return run((store) =>
        store.createProjectLink(
          projectId,
          { target: { type: picked.pickType, id: picked.id }, question_id: question ? question.id : null, role },
          picked.passage ? { label: picked.label, passage: picked.passage } : { label: picked.label },
        ),
      )
    },

    saveLink(link, fields) {
      const projectId = current().id
      return save(`link:${link.id}`, (store) =>
        store.saveProjectRecord('link', projectId, link.id, { ...fields }, link.revision),
      )
    },

    removeLink(link) {
      const projectId = current().id
      return whileRemoving([`link:${link.id}`], () =>
        run(
          (store) => store.deleteProjectRecord('link', projectId, link.id, linkLabel(link)),
          t('projects.error.delete'),
        ),
      )
    },

    trackDraft(changed) {
      return intents.trackDraft(changed)
    },

    recordEditor<T extends { open: boolean; busy: boolean }>(record: EditedRecord, spec: RecordEditorSpec<T>): T {
      const key = `${record.kind}:${record.id}`
      const known = editors.get(key)
      const state = known ? (known.state as T) : (reactive(spec.create()) as T)
      const resume = (changes: Record<string, string>, opened: Record<string, string>) => spec.resume(state, changes, opened)
      // An unmounted instance would open the editor on the record it last showed.
      if (getCurrentScope()) {
        onScopeDispose(() => {
          const tracked = editors.get(key)
          if (tracked?.resume === resume) tracked.resume = null
        })
      }
      const waiting = resuming.get(key)
      if (waiting) {
        resuming.delete(key)
        resume(waiting.changes, waiting.opened)
      }
      if (known) {
        known.resume = resume
        return state
      }
      const dirty = () => spec.dirty(state)
      const guard = intents.trackDraft(dirty)
      editors.set(key, { record, state, dirty, describe: () => spec.describe(state), resume, guard })
      // A pending Save keeps its draft: the text goes only when the editor closes.
      const typed = () => {
        if (!state.open) return null
        const changes = spec.changes(state)
        return Object.keys(changes).length ? JSON.stringify([spec.baseRevision(state), changes]) : null
      }
      scope.run(() => {
        watch(dirty, () => guard.sync())
        watch(
          typed,
          (now) => {
            if (now === null) {
              drafts.hold(key, null)
              return
            }
            const changes = spec.changes(state)
            const { title, fields } = spec.describe(state)
            // The draft lists what the researcher changed, not every field of the form.
            const changed = fields
              .filter((field) => field.name in changes)
              .map(({ label, value }) => ({ label, value: value.trim() ? value : t('projects.recovered.cleared') }))
            const all = spec.opened(state)
            const opened = Object.fromEntries(Object.keys(changes).map((name) => [name, all[name]]))
            drafts.hold(key, { record, title, fields: changed, changes, opened, baseRevision: spec.baseRevision(state) })
          },
          { immediate: true },
        )
      })
      return state
    },

    isOpen(record) {
      const key = `${record.kind}:${record.id}`
      return resuming.has(key) || (editors.get(key)?.state.open ?? false)
    },

    strandedDrafts() {
      const stranded: StrandedDraft[] = []
      for (const [key, tracked] of editors) {
        // A write of the editor itself, such as its own Remove, is still in flight.
        if (tracked.state.busy || !tracked.dirty() || present(tracked.record)) continue
        const { title, fields } = tracked.describe()
        const text = fields.filter((field) => !field.choice && field.value.trim()).map(({ label, value }) => ({ label, value }))
        stranded.push({ key, ...tracked.record, title, fields: text })
      }
      return stranded
    },

    discardStranded: forget,

    recoveredDrafts() {
      return drafts.recovered.value
    },

    canResume(draft) {
      const key = `${draft.record.kind}:${draft.record.id}`
      return (
        !draft.reviewOnly &&
        present(draft.record) &&
        !removing.has(key) &&
        !resuming.has(key) &&
        !editors.get(key)?.state.open
      )
    },

    async resumeDraft(draft) {
      const key = `${draft.record.kind}:${draft.record.id}`
      // A read during the adoption may have removed the record or opened its editor, and a removal may have started.
      const usable = () => present(draft.record) && !removing.has(key) && !editors.get(key)?.state.open
      if (!this.canResume(draft) || !(await drafts.take(key, draft, usable))) return
      const tracked = editors.get(key)
      if (tracked?.resume) tracked.resume(draft.changes, draft.opened)
      else resuming.set(key, { changes: draft.changes, opened: draft.opened })
    },

    discardRecovered(draft) {
      return drafts.discard(draft)
    },

    close() {
      drafts.close(saving)
      scope.stop()
      for (const tracked of editors.values()) tracked.guard.release()
      editors.clear()
    },
  }
}
