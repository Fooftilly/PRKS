<script setup lang="ts">
import { inject, nextTick, onMounted, reactive, ref, toRefs, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import PrksField from '../../components/PrksField.vue'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { PROJECT_STATES, type ProjectDetail, type ProjectState } from '../../api/projects'
import { projectEditingKey } from './editing'
import ProjectSavedElsewhere from './ProjectSavedElsewhere.vue'
import {
  changedFields,
  clashedFields,
  elsewhereNoteId,
  projectEditorDomId,
  projectStateLabel,
  rebasedDraft,
  resumedClashes,
  resumedDraft,
  resumedFields,
} from './view'

const props = defineProps<{
  project: ProjectDetail
}>()

const emit = defineEmits<{
  done: []
}>()

const editing = inject(projectEditingKey)
const uid = projectEditorDomId('overview')
const titleInput = ref<HTMLInputElement | null>(null)
const titleError = ref<string | null>(null)
function fieldsOf(project: ProjectDetail) {
  return {
    title: project.title,
    purpose: project.purpose,
    scope: project.scope,
    description: project.description,
    state: project.state as ProjectState,
  }
}
function blankEditor() {
  return {
    open: false,
    busy: false,
    status: null as EditStatus | null,
    baseRevision: props.project.revision,
    opened: fieldsOf(props.project),
    draft: fieldsOf(props.project),
    elsewhere: {} as Partial<ReturnType<typeof fieldsOf>>,
    /** Fields of a recovered draft: changes whatever the copy holds. */
    kept: [] as string[],
    keepSaved: {} as Record<string, boolean>,
  }
}
function dirty(state: ReturnType<typeof blankEditor>): boolean {
  return state.open && !state.busy && Object.keys(changedFields(state.draft, state.opened, state.kept)).length > 0
}
function describe(state: ReturnType<typeof blankEditor>) {
  const fields = [
    { name: 'title', label: t('projects.detail.title'), value: state.draft.title },
    { name: 'state', label: t('projects.detail.state'), value: projectStateLabel(state.draft.state), choice: true },
    { name: 'purpose', label: t('projects.detail.purpose'), value: state.draft.purpose },
    { name: 'scope', label: t('projects.detail.scope'), value: state.draft.scope },
    { name: 'description', label: t('projects.detail.description'), value: state.draft.description },
  ]
  return { title: state.opened.title, fields }
}
type Editor = ReturnType<typeof blankEditor>
const spec = {
  create: blankEditor,
  dirty,
  describe,
  changes: (state: Editor) => changedFields(state.draft, state.opened, state.kept),
  baseRevision: (state: Editor) => state.baseRevision,
  opened: (state: Editor) => state.opened,
  resume(state: Editor, changes: Record<string, string>, opened: Record<string, string>) {
    Object.assign(state, blankEditor())
    state.elsewhere = resumedClashes(state.draft, changes, opened)
    state.kept = resumedFields(state.draft, changes)
    state.draft = resumedDraft(state.draft, changes)
    state.open = true
  },
}
const editor = editing ? editing.recordEditor({ kind: 'project', id: props.project.id }, spec) : reactive(blankEditor())
const { busy, status, draft, elsewhere } = toRefs(editor)
if (!editor.open) {
  Object.assign(editor, blankEditor())
  editor.open = true
}

function rebase(): void {
  const current = fieldsOf(props.project)
  elsewhere.value = clashedFields(elsewhere.value, draft.value, editor.opened, current, editor.kept)
  draft.value = rebasedDraft(draft.value, editor.opened, current, editor.kept)
  editor.opened = current
  editor.baseRevision = props.project.revision
}
// A copy saved in another place moves the open draft onto it: the next Save names its revision.
watch(
  () => props.project.revision,
  () => {
    if (editor.baseRevision !== props.project.revision) rebase()
  },
  { immediate: true },
)

watch(
  () => draft.value.title.trim(),
  (title) => {
    if (title) titleError.value = null
  },
)

onMounted(() => void nextTick(() => titleInput.value?.focus()))

function done(): void {
  editor.open = false
  emit('done')
}

async function save(): Promise<void> {
  const title = draft.value.title.trim()
  if (!editing || busy.value) return
  if (!title && !editor.keepSaved.title) {
    titleError.value = t('projects.edit.textRequired')
    titleInput.value?.focus()
    return
  }
  const changes = changedFields({ ...draft.value, title }, editor.opened, editor.kept, editor.keepSaved)
  if (Object.keys(changes).length === 0) {
    done()
    return
  }
  busy.value = true
  try {
    status.value = await editing.saveProject(changes, editor.baseRevision)
  } finally {
    busy.value = false
  }
  if (!status.value) done()
  else {
    // A pinned Save can be used from below the status line.
    await nextTick()
    titleInput.value?.form?.querySelector('.overview-status')?.scrollIntoView?.({ block: 'nearest' })
  }
}
</script>

<template>
  <form class="prks-project-form" data-project-editor="overview" @submit.prevent="save">
    <div class="overview-toolbar">
      <PrksResearchSectionHead :title="t('projects.detail.overview')" heading-id="prks-project-overview-h" />
      <div class="prks-project-form__actions">
        <PrksButton
          id="prks-project-overview-save"
          icon="check"
          type="submit"
          variant="primary"
          size="sm"
          :busy="busy"
          :busy-label="t('common.status.saving')"
        >
          {{ t('common.action.save') }}
        </PrksButton>
        <PrksButton icon="x" variant="ghost" size="sm" :disabled="busy" @click="done">
          {{ t('common.action.cancel') }}
        </PrksButton>
      </div>
    </div>
    <PrksEditStatus class="overview-status" :status="status" />
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :also-described-by="elsewhereNoteId(`${uid}-title`, elsewhere.title)"
      :label="t('projects.detail.title')"
      :for-id="`${uid}-title`"
      :error="editor.keepSaved.title ? null : titleError"
    >
      <input
        :id="`${uid}-title`"
        data-field="title"
        ref="titleInput"
        v-model="draft.title"
        :readonly="busy"
        type="text"
        class="prks-input"
        maxlength="240"
        autocomplete="off"
        :required="!editor.keepSaved.title"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
      >
    </PrksField>
    <ProjectSavedElsewhere
      v-model="editor.keepSaved.title"
      :for-id="`${uid}-title`"
      field="title"
      :draft="draft.title"
      :value="elsewhere.title"
      :disabled="busy"
    />
    <PrksChoiceGroup
      :id="`${uid}-state`"
      v-model="draft.state"
      :label="t('projects.detail.state')"
      :choices="PROJECT_STATES"
      :label-for="projectStateLabel"
      :disabled="busy"
      :described-by="elsewhereNoteId(`${uid}-state`, elsewhere.state)"
    />
    <ProjectSavedElsewhere
      v-model="editor.keepSaved.state"
      :for-id="`${uid}-state`"
      field="state"
      :draft="draft.state"
      :value="elsewhere.state && projectStateLabel(elsewhere.state)"
      :disabled="busy"
    />
    <div class="overview-context">
      <div>
        <PrksField
          v-slot="{ labelledBy, describedBy }"
          :also-described-by="elsewhereNoteId(`${uid}-purpose`, elsewhere.purpose)"
          :label="t('projects.detail.purpose')"
          :for-id="`${uid}-purpose`"
        >
          <textarea
            :id="`${uid}-purpose`"
            data-field="purpose"
            v-model="draft.purpose"
            :readonly="busy"
            class="prks-textarea prks-textarea--short"
            maxlength="4000"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
          ></textarea>
        </PrksField>
        <ProjectSavedElsewhere
          v-model="editor.keepSaved.purpose"
          :for-id="`${uid}-purpose`"
          field="purpose"
          :draft="draft.purpose"
          :value="elsewhere.purpose"
          :disabled="busy"
        />
      </div>
      <div>
        <PrksField
          v-slot="{ labelledBy, describedBy }"
          :also-described-by="elsewhereNoteId(`${uid}-scope`, elsewhere.scope)"
          :label="t('projects.detail.scope')"
          :for-id="`${uid}-scope`"
          :help="t('projects.detail.scopeHelp')"
        >
          <textarea
            :id="`${uid}-scope`"
            data-field="scope"
            v-model="draft.scope"
            :readonly="busy"
            class="prks-textarea prks-textarea--short"
            maxlength="20000"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
          ></textarea>
        </PrksField>
        <ProjectSavedElsewhere
          v-model="editor.keepSaved.scope"
          :for-id="`${uid}-scope`"
          field="scope"
          :draft="draft.scope"
          :value="elsewhere.scope"
          :disabled="busy"
        />
      </div>
    </div>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :also-described-by="elsewhereNoteId(`${uid}-description`, elsewhere.description)"
      :label="t('projects.detail.description')"
      :for-id="`${uid}-description`"
    >
      <textarea
        :id="`${uid}-description`"
        data-field="description"
        v-model="draft.description"
        :readonly="busy"
        class="prks-textarea"
        maxlength="100000"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
      ></textarea>
    </PrksField>
    <ProjectSavedElsewhere
      v-model="editor.keepSaved.description"
      :for-id="`${uid}-description`"
      field="description"
      :draft="draft.description"
      :value="elsewhere.description"
      :disabled="busy"
    />
  </form>
</template>

<style scoped>
/* In a single pane the ribbon and tabs stick to the top of the mobile page.
   A split pane scrolls below both bars. */
@media (max-width: 900px) {
  :global(.prks-workspace-canvas--stacked [data-project-editor="overview"]) {
    --overview-inset: calc(49px + var(--control-height-lg));
    --overview-top-padding: var(--space-md);
  }
}
.overview-toolbar {
  position: sticky;
  top: var(--overview-inset, 0px);
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-xs);
  padding-block: var(--overview-top-padding, var(--space-xs)) var(--space-xs);
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.prks-project-form__actions { flex-wrap: wrap; }
.overview-context {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr));
  gap: var(--space-md);
}
.overview-context > div {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  min-width: 0;
}
.overview-context .project-comparison { margin-block-start: auto; }
.overview-status,
.prks-project-form :is(input, textarea) {
  scroll-margin-top: calc(var(--overview-inset, 0px) + 6rem);
  outline-offset: -2px;
}
[data-field="description"] { min-height: 7rem; }
@media (pointer: coarse), (max-width: 900px) {
  .prks-project-form :is(input, textarea) { font-size: max(1rem, 16px); }
  [data-field="title"] { min-height: 44px; }
}
</style>
