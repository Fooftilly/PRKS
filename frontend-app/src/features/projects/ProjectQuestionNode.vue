<script setup lang="ts">
import { computed, inject, nextTick, reactive, ref, toRefs, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksField from '../../components/PrksField.vue'
import HighlightInsert from '../highlights/HighlightInsert.vue'
import { LinkedText } from '../passages/linked-text'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { QUESTION_STATES, type ProjectQuestion, type QuestionState } from '../../api/projects'
import ProjectMatchBar from './ProjectMatchBar.vue'
import { projectEditingKey, type EditOutcome } from './editing'
import ProjectLinkItem from './ProjectLinkItem.vue'
import ProjectSavedElsewhere from './ProjectSavedElsewhere.vue'
import {
  changedFields,
  clashedFields,
  elsewhereNoteId,
  evidenceGroups,
  evidenceLabel,
  projectEditorDomId,
  questionKindLabel,
  questionStateLabel,
  rebasedDraft,
  resumedClashes,
  resumedDraft,
  resumedFields,
  type QuestionNode,
} from './view'

defineOptions({ name: 'ProjectQuestionNode' })

const props = defineProps<{
  node: QuestionNode
  /** Ids of this node and its siblings, in display order. */
  siblings: readonly string[]
  ordering: boolean
}>()

const editing = inject(projectEditingKey)

const question = computed(() => props.node.question)
const isProblem = computed(() => question.value.kind === 'open_problem')
const formId = projectEditorDomId('question')
const headingId = `${formId}-h`
const index = computed(() => props.siblings.indexOf(question.value.id))
const groups = computed(() => evidenceGroups(props.node.links))
const childIds = computed(() => props.node.children.map((child) => child.question.id))

function fieldsOf(q: ProjectQuestion) {
  return { statement: q.statement, state: q.state as QuestionState, notes: q.notes, resolution: q.resolution }
}
function blankDraft() {
  return fieldsOf(props.node.question)
}
function blankEditor() {
  return {
    open: false,
    busy: false,
    status: null as EditStatus | null,
    draft: blankDraft(),
    /** The question as the editor opened on it; its revision is the save's base. */
    base: props.node.question,
    elsewhere: {} as Partial<ReturnType<typeof fieldsOf>>,
    /** Fields of a recovered draft: changes whatever the copy holds. */
    kept: [] as string[],
    keepSaved: {} as Record<string, boolean>,
  }
}
function dirty(state: ReturnType<typeof blankEditor>): boolean {
  return state.open && !state.busy && Object.keys(changedFields(state.draft, fieldsOf(state.base), state.kept)).length > 0
}
function describe(state: ReturnType<typeof blankEditor>) {
  const fields = [
    {
      name: 'statement',
      label: state.base.kind === 'open_problem' ? t('projects.question.claim') : t('projects.question.statement'),
      value: state.draft.statement,
    },
    { name: 'state', label: t('projects.question.state'), value: questionStateLabel(state.draft.state), choice: true },
    { name: 'notes', label: t('projects.question.notes'), value: state.draft.notes },
    { name: 'resolution', label: t('projects.question.resolution'), value: state.draft.resolution },
  ]
  return { title: state.base.statement, fields }
}
type Editor = ReturnType<typeof blankEditor>
const spec = {
  create: blankEditor,
  dirty,
  describe,
  changes: (state: Editor) => changedFields(state.draft, fieldsOf(state.base), state.kept),
  baseRevision: (state: Editor) => state.base.revision,
  opened: (state: Editor) => fieldsOf(state.base),
  resume(state: Editor, changes: Record<string, string>, opened: Record<string, string>) {
    Object.assign(state, blankEditor())
    state.elsewhere = resumedClashes(state.draft, changes, opened)
    state.kept = resumedFields(state.draft, changes)
    state.draft = resumedDraft(state.draft, changes)
    state.open = true
  },
}
const editor = editing ? editing.recordEditor({ kind: 'question', id: props.node.question.id }, spec) : reactive(blankEditor())
const { open, busy, status, draft, base, elsewhere } = toRefs(editor)

function rebase(): void {
  const opened = fieldsOf(base.value)
  const current = fieldsOf(props.node.question)
  elsewhere.value = clashedFields(elsewhere.value, draft.value, opened, current, editor.kept)
  draft.value = rebasedDraft(draft.value, opened, current, editor.kept)
  base.value = props.node.question
}
// A copy saved in another place moves an open draft onto it: the next Save names its revision.
// A refresh can also remount this question elsewhere.
watch(
  () => props.node.question.revision,
  () => {
    if (open.value && base.value.revision !== props.node.question.revision) rebase()
  },
  { immediate: true },
)

const actionsEl = ref<HTMLElement | null>(null)
// A move disables its arrow while busy and moves this row when the order lands; both drop
// focus to the page. Restore it after each, unless focus went elsewhere.
let refocus: { step: -1 | 1; index: number } | null = null

function focusMoved(): void {
  const pending = refocus
  if (!pending || busy.value) return
  if (index.value === pending.index) refocus = null
  if (!props.ordering || (document.activeElement && document.activeElement !== document.body)) return
  const arrow = (step: -1 | 1) =>
    actionsEl.value?.querySelector<HTMLButtonElement>(`[data-prks-role="project-question-${step < 0 ? 'up' : 'down'}"]:not(:disabled)`)
  ;(arrow(pending.step) ?? arrow(pending.step < 0 ? 1 : -1))?.focus()
}

watch(index, (now) => {
  if (refocus && now !== refocus.index) refocus = null
  focusMoved()
}, { flush: 'post' })

async function move(step: -1 | 1): Promise<void> {
  refocus = { step, index: index.value + step }
  const moved = await act((ops) => ops.moveQuestion(props.siblings, question.value.id, step))
  await nextTick()
  focusMoved()
  if (!moved) refocus = null
}

watch(() => props.ordering, (ordering) => { if (!ordering) refocus = null })

async function act(run: (ops: NonNullable<typeof editing>) => Promise<EditOutcome>): Promise<boolean> {
  if (!editing || busy.value) return false
  busy.value = true
  try {
    status.value = await run(editing)
  } finally {
    busy.value = false
  }
  return !status.value
}

const statementError = ref<string | null>(null)
watch(
  () => draft.value.statement.trim(),
  (statement) => {
    if (statement) statementError.value = null
  },
)

function startEdit(): void {
  base.value = props.node.question
  draft.value = blankDraft()
  elsewhere.value = {}
  editor.kept = []
  editor.keepSaved = {}
  status.value = null
  open.value = true
}

function cancel(): void {
  open.value = false
  status.value = null
}

async function save(): Promise<void> {
  const statement = draft.value.statement.trim()
  if (!statement && !editor.keepSaved.statement) {
    statementError.value = t('projects.edit.textRequired')
    document.getElementById(`${formId}-statement`)?.focus()
    return
  }
  const changes = changedFields({ ...draft.value, statement }, fieldsOf(base.value), editor.kept, editor.keepSaved)
  if (Object.keys(changes).length === 0) {
    open.value = false
    return
  }
  const saved = await act((ops) => ops.saveQuestion(base.value, changes))
  if (saved) open.value = false
}
</script>

<template>
  <li
    class="prks-project-question"
    :class="{ 'prks-project-question--problem': isProblem }"
    :data-prks-project-question="question.id"
    :aria-labelledby="headingId"
  >
    <ProjectMatchBar kind="question" :id="question.id" />
    <div class="prks-project-question__head">
      <div class="prks-project-question__identity">
        <p class="prks-project-question__kicker">
          {{ isProblem ? t('projects.question.claim') : questionKindLabel(question.kind) }}
          <span class="prks-summary-sep" aria-hidden="true"> · </span>
          <span data-prks-role="project-question-state">{{ questionStateLabel(question.state) }}</span>
        </p>
        <h3 :id="headingId" class="prks-project-question__statement">{{ question.statement }}</h3>
      </div>
      <div v-if="!open" ref="actionsEl" class="prks-project-question__actions">
        <template v-if="ordering && siblings.length > 1">
          <PrksButton
            icon="arrowUp"
            :compact-label="t('projects.question.moveUp')"
            variant="ghost"
            size="sm"
            :disabled="busy || index <= 0"
            :aria-label="t('projects.question.moveUp')"
            data-prks-role="project-question-up"
            @click="move(-1)"
          />
          <PrksButton
            icon="arrowDown"
            :compact-label="t('projects.question.moveDown')"
            variant="ghost"
            size="sm"
            :disabled="busy || index < 0 || index >= siblings.length - 1"
            :aria-label="t('projects.question.moveDown')"
            data-prks-role="project-question-down"
            @click="move(1)"
          />
        </template>
        <template v-else>
          <PrksButton icon="pencil" :compact-label="t('common.action.edit')" variant="ghost" size="sm" :disabled="busy" data-prks-role="project-question-edit" @click="startEdit" />
          <PrksButton
            icon="list-plus"
            :compact-label="t('projects.question.addSubquestion')"
            variant="ghost"
            size="sm"
            :disabled="busy"
            data-prks-role="project-question-add-sub"
            @click="act((ops) => ops.addQuestion(question.kind, question))"
          />
          <PrksButton
            icon="trash"
            :compact-label="t('common.action.delete')"
            variant="quiet-danger"
            size="sm"
            :disabled="busy"
            data-prks-role="project-question-delete"
            @click="act((ops) => ops.deleteQuestion(question))"
          />
        </template>
      </div>
    </div>

    <template v-if="!open">
      <p v-if="question.notes" class="prks-project-text prks-project-question__notes"><LinkedText :text="question.notes" /></p>
      <div v-if="question.resolution" class="prks-project-question__resolution">
        <p class="prks-project-question__label">{{ t('projects.question.resolution') }}</p>
        <p class="prks-project-text"><LinkedText :text="question.resolution" /></p>
      </div>
    </template>

    <form v-else class="prks-project-form" @submit.prevent="save">
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-statement`, elsewhere.statement)"
        :label="isProblem ? t('projects.question.claim') : t('projects.question.statement')"
        :for-id="`${formId}-statement`"
        :error="editor.keepSaved.statement ? null : statementError"
      >
        <input
          :id="`${formId}-statement`"
          v-model="draft.statement"
          :readonly="busy"
          type="text"
          class="prks-input"
          maxlength="2000"
          autocomplete="off"
          :required="!editor.keepSaved.statement"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
      <ProjectSavedElsewhere
        v-model="editor.keepSaved.statement"
        :for-id="`${formId}-statement`"
        field="statement"
        :draft="draft.statement"
        :value="elsewhere.statement"
        :disabled="busy"
      />
      <PrksChoiceGroup
        :id="`${formId}-state`"
        v-model="draft.state"
        :label="t('projects.question.state')"
        :choices="QUESTION_STATES"
        :label-for="questionStateLabel"
        :disabled="busy"
        :described-by="elsewhereNoteId(`${formId}-state`, elsewhere.state)"
      />
      <ProjectSavedElsewhere
        v-model="editor.keepSaved.state"
        :for-id="`${formId}-state`"
        field="state"
        :draft="draft.state"
        :value="elsewhere.state && questionStateLabel(elsewhere.state)"
        :disabled="busy"
      />
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-notes`, elsewhere.notes)"
        :label="t('projects.question.notes')"
        :for-id="`${formId}-notes`"
      >
        <textarea
          :id="`${formId}-notes`"
          v-model="draft.notes"
          :readonly="busy"
          class="prks-textarea prks-textarea--short"
          maxlength="100000"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        ></textarea>
        <HighlightInsert :text="draft.notes" :name="t('projects.question.notes')" plain :disabled="busy" />
      </PrksField>
      <ProjectSavedElsewhere
        v-model="editor.keepSaved.notes"
        :for-id="`${formId}-notes`"
        field="notes"
        :draft="draft.notes"
        :value="elsewhere.notes"
        :disabled="busy"
      />
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-resolution`, elsewhere.resolution)"
        :label="t('projects.question.resolution')"
        :for-id="`${formId}-resolution`"
        :help="t('projects.question.resolutionHelp')"
      >
        <textarea
          :id="`${formId}-resolution`"
          v-model="draft.resolution"
          :readonly="busy"
          class="prks-textarea prks-textarea--short"
          maxlength="100000"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        ></textarea>
        <HighlightInsert :text="draft.resolution" :name="t('projects.question.resolution')" plain :disabled="busy" />
      </PrksField>
      <ProjectSavedElsewhere
        v-model="editor.keepSaved.resolution"
        :for-id="`${formId}-resolution`"
        field="resolution"
        :draft="draft.resolution"
        :value="elsewhere.resolution"
        :disabled="busy"
      />
      <div class="prks-project-form__actions">
        <PrksButton icon="check" type="submit" variant="primary" size="sm" :busy="busy" :busy-label="t('common.status.saving')">
          {{ t('common.action.save') }}
        </PrksButton>
        <PrksButton icon="x" variant="ghost" size="sm" :disabled="busy" @click="cancel">
          {{ t('common.action.cancel') }}
        </PrksButton>
      </div>
    </form>
    <PrksEditStatus :status="status" />

    <div v-if="groups.length" class="prks-project-question__evidence">
      <section v-for="group in groups" :key="group.role" class="prks-project-evidence" :data-prks-evidence="group.role">
        <p class="prks-project-question__label">{{ evidenceLabel(group.role) }}</p>
        <ul class="prks-project-links">
          <ProjectLinkItem v-for="link in group.links" :key="link.id" :link="link" :on-question="true" />
        </ul>
      </section>
    </div>
    <p v-else-if="isProblem" class="meta-row">{{ t('projects.question.noEvidence') }}</p>
    <div v-if="!open" class="prks-project-question__link-actions">
      <template v-if="isProblem">
        <PrksButton
          size="sm"
          :disabled="busy"
          data-prks-role="project-add-supporting"
          @click="act((ops) => ops.linkRecord(question, 'supports'))"
        >
          {{ t('projects.link.addSupporting') }}
        </PrksButton>
        <PrksButton
          size="sm"
          :disabled="busy"
          data-prks-role="project-add-contrary"
          @click="act((ops) => ops.linkRecord(question, 'contrary'))"
        >
          {{ t('projects.link.addContrary') }}
        </PrksButton>
      </template>
      <template v-else>
        <PrksButton
          size="sm"
          :disabled="busy"
          icon="link"
          data-prks-role="project-question-link"
          @click="act((ops) => ops.linkRecord(question, 'related'))"
        >
          {{ t('projects.link.linkRecord') }}
        </PrksButton>
        <PrksButton
          size="sm"
          :disabled="busy"
          icon="reply"
          data-prks-role="project-question-answer"
          @click="act((ops) => ops.linkRecord(question, 'answer'))"
        >
          {{ t('projects.link.pickAnswer') }}
        </PrksButton>
      </template>
    </div>

    <ol v-if="node.children.length" class="prks-project-questions prks-project-questions--nested">
      <ProjectQuestionNode
        v-for="child in node.children"
        :key="child.question.id"
        :node="child"
        :siblings="childIds"
        :ordering="ordering"
      />
    </ol>
  </li>
</template>
