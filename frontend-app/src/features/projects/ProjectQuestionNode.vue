<script setup lang="ts">
import { computed, inject, reactive, ref, toRefs, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksField from '../../components/PrksField.vue'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { QUESTION_STATES, type ProjectQuestion, type QuestionState } from '../../api/projects'
import { projectEditingKey, type EditOutcome } from './editing'
import ProjectLinkItem from './ProjectLinkItem.vue'
import ProjectSavedElsewhere from './ProjectSavedElsewhere.vue'
import {
  changedFields,
  clashedFields,
  elsewhereNoteId,
  keptBaseline,
  evidenceGroups,
  projectEditorDomId,
  questionKindLabel,
  questionStateLabel,
  rebasedDraft,
  resumedBaseline,
  resumedClashes,
  resumedDraft,
  type QuestionNode,
} from './view'

defineOptions({ name: 'ProjectQuestionNode' })

const props = defineProps<{
  node: QuestionNode
  /** Ids of this node and its siblings, in display order. */
  siblings: readonly string[]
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
    typedOn: {} as Partial<ReturnType<typeof fieldsOf>>,
  }
}
/** The values the draft counts its changes from. */
function baseline(state: ReturnType<typeof blankEditor>): ReturnType<typeof fieldsOf> {
  return { ...fieldsOf(state.base), ...state.typedOn }
}
function dirty(state: ReturnType<typeof blankEditor>): boolean {
  return state.open && !state.busy && Object.keys(changedFields(state.draft, baseline(state))).length > 0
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
  changes: (state: Editor) => changedFields(state.draft, baseline(state)),
  baseRevision: (state: Editor) => state.base.revision,
  opened: (state: Editor) => baseline(state),
  resume(state: Editor, changes: Record<string, string>, opened: Record<string, string>) {
    Object.assign(state, blankEditor())
    state.elsewhere = resumedClashes(state.draft, changes, opened)
    state.typedOn = resumedBaseline(state.draft, changes, opened)
    state.draft = resumedDraft(state.draft, changes)
    state.open = true
  },
}
const editor = editing ? editing.recordEditor({ kind: 'question', id: props.node.question.id }, spec) : reactive(blankEditor())
const { open, busy, status, draft, base, elsewhere } = toRefs(editor)

function rebase(): void {
  const opened = baseline(editor)
  const current = fieldsOf(props.node.question)
  elsewhere.value = clashedFields(elsewhere.value, draft.value, opened, current)
  draft.value = rebasedDraft(draft.value, opened, current)
  base.value = props.node.question
  editor.typedOn = keptBaseline(editor.typedOn, draft.value, current)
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

function groupLabel(role: string): string {
  if (role === 'supports') return t('projects.question.supporting')
  if (role === 'contrary') return t('projects.question.contrary')
  if (role === 'answer') return t('projects.question.answers')
  return t('projects.question.related')
}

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
  editor.typedOn = {}
  status.value = null
  open.value = true
}

function cancel(): void {
  open.value = false
  status.value = null
}

async function save(): Promise<void> {
  const statement = draft.value.statement.trim()
  if (!statement) {
    statementError.value = t('projects.edit.textRequired')
    document.getElementById(`${formId}-statement`)?.focus()
    return
  }
  const changes = changedFields({ ...draft.value, statement }, baseline(editor))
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
    <div class="prks-project-question__head">
      <div class="prks-project-question__identity">
        <p class="prks-project-question__kicker">
          {{ isProblem ? t('projects.question.claim') : questionKindLabel(question.kind) }}
          <span class="prks-summary-sep" aria-hidden="true"> · </span>
          <span data-prks-role="project-question-state">{{ questionStateLabel(question.state) }}</span>
        </p>
        <h4 :id="headingId" class="prks-project-question__statement">{{ question.statement }}</h4>
      </div>
      <div v-if="!open" class="prks-project-question__actions">
        <PrksButton variant="ghost" size="sm" :disabled="busy" data-prks-role="project-question-edit" @click="startEdit">
          {{ t('common.action.edit') }}
        </PrksButton>
        <PrksButton
          variant="ghost"
          size="sm"
          :disabled="busy"
          data-prks-role="project-question-add-sub"
          @click="act((ops) => ops.addQuestion(question.kind, question))"
        >
          {{ t('projects.question.addSubquestion') }}
        </PrksButton>
        <PrksButton
          variant="ghost"
          size="sm"
          :disabled="busy || index <= 0"
          :aria-label="t('projects.question.moveUp')"
          @click="act((ops) => ops.moveQuestion(siblings, question.id, -1))"
        >
          ↑
        </PrksButton>
        <PrksButton
          variant="ghost"
          size="sm"
          :disabled="busy || index < 0 || index >= siblings.length - 1"
          :aria-label="t('projects.question.moveDown')"
          @click="act((ops) => ops.moveQuestion(siblings, question.id, 1))"
        >
          ↓
        </PrksButton>
        <PrksButton
          variant="quiet-danger"
          size="sm"
          :disabled="busy"
          data-prks-role="project-question-delete"
          @click="act((ops) => ops.deleteQuestion(question))"
        >
          {{ t('common.action.delete') }}
        </PrksButton>
      </div>
    </div>

    <template v-if="!open">
      <p v-if="question.notes" class="prks-project-text prks-project-question__notes">{{ question.notes }}</p>
      <div v-if="question.resolution" class="prks-project-question__resolution">
        <p class="prks-project-question__label">{{ t('projects.question.resolution') }}</p>
        <p class="prks-project-text">{{ question.resolution }}</p>
      </div>
    </template>

    <form v-else class="prks-project-form" @submit.prevent="save">
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-statement`, elsewhere.statement)"
        :label="isProblem ? t('projects.question.claim') : t('projects.question.statement')"
        :for-id="`${formId}-statement`"
        :error="statementError"
      >
        <input
          :id="`${formId}-statement`"
          v-model="draft.statement"
          :readonly="busy"
          type="text"
          class="prks-input"
          maxlength="2000"
          autocomplete="off"
          required
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
      <ProjectSavedElsewhere :for-id="`${formId}-statement`" field="statement" :value="elsewhere.statement" />
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-state`, elsewhere.state)"
        :label="t('projects.question.state')"
        :for-id="`${formId}-state`"
      >
        <select
          :id="`${formId}-state`"
          v-model="draft.state"
          :disabled="busy"
          class="prks-select"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
          <option v-for="state in QUESTION_STATES" :key="state" :value="state">{{ questionStateLabel(state) }}</option>
        </select>
      </PrksField>
      <ProjectSavedElsewhere :for-id="`${formId}-state`" field="state" :value="elsewhere.state && questionStateLabel(elsewhere.state)" />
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
      </PrksField>
      <ProjectSavedElsewhere :for-id="`${formId}-notes`" field="notes" :value="elsewhere.notes" />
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
      </PrksField>
      <ProjectSavedElsewhere :for-id="`${formId}-resolution`" field="resolution" :value="elsewhere.resolution" />
      <div class="prks-project-form__actions">
        <PrksButton type="submit" variant="primary" size="sm" :busy="busy" :busy-label="t('common.status.saving')">
          {{ t('common.action.save') }}
        </PrksButton>
        <PrksButton variant="ghost" size="sm" :disabled="busy" @click="cancel">
          {{ t('common.action.cancel') }}
        </PrksButton>
      </div>
    </form>
    <PrksEditStatus :status="status" />

    <div v-if="groups.length" class="prks-project-question__evidence">
      <section v-for="group in groups" :key="group.role" class="prks-project-evidence" :data-prks-evidence="group.role">
        <p class="prks-project-question__label">{{ groupLabel(group.role) }}</p>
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
      <PrksButton
        v-else
        size="sm"
        :disabled="busy"
        data-prks-role="project-question-link"
        @click="act((ops) => ops.linkRecord(question, 'related'))"
      >
        {{ t('projects.link.linkRecord') }}
      </PrksButton>
    </div>

    <ol v-if="node.children.length" class="prks-project-questions prks-project-questions--nested">
      <ProjectQuestionNode
        v-for="child in node.children"
        :key="child.question.id"
        :node="child"
        :siblings="childIds"
      />
    </ol>
  </li>
</template>
