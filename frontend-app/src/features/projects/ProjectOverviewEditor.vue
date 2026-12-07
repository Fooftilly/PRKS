<script setup lang="ts">
import { inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksField from '../../components/PrksField.vue'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { PROJECT_STATES, type ProjectDetail, type ProjectState } from '../../api/projects'
import { projectEditingKey } from './editing'
import { projectEditorDomId, projectStateLabel } from './view'

const props = defineProps<{
  project: ProjectDetail
}>()

const emit = defineEmits<{
  done: []
}>()

const editing = inject(projectEditingKey)
const uid = projectEditorDomId('overview')
const busy = ref(false)
const status = ref<EditStatus | null>(null)
const titleInput = ref<HTMLInputElement | null>(null)
let baseRevision = props.project.revision
const opened = {
  title: props.project.title,
  purpose: props.project.purpose,
  scope: props.project.scope,
  description: props.project.description,
  state: props.project.state as ProjectState,
}
const draft = ref({ ...opened })

const draftGuard = editing?.trackDraft(
  () => !busy.value && (Object.keys(opened) as (keyof typeof opened)[]).some((key) => draft.value[key] !== opened[key]),
)
watch([draft, busy], () => draftGuard?.sync(), { deep: true })
onBeforeUnmount(() => draftGuard?.release())

onMounted(() => void nextTick(() => titleInput.value?.focus()))

async function save(): Promise<void> {
  const title = draft.value.title.trim()
  if (!editing || busy.value || !title) return
  busy.value = true
  try {
    status.value = await editing.saveProject({ ...draft.value, title }, baseRevision)
  } finally {
    busy.value = false
  }
  // The draft stays; the next Save is a deliberate overwrite of the copy now shown.
  if (status.value?.kind === 'conflict') baseRevision = props.project.revision
  if (!status.value) emit('done')
}
</script>

<template>
  <form class="prks-project-form" data-project-editor="overview" @submit.prevent="save">
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('projects.detail.title')" :for-id="`${uid}-title`">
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
        required
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
      >
    </PrksField>
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('projects.detail.state')" :for-id="`${uid}-state`">
      <select
        :id="`${uid}-state`"
        data-field="state"
        v-model="draft.state"
        :disabled="busy"
        class="prks-select"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
      >
        <option v-for="state in PROJECT_STATES" :key="state" :value="state">{{ projectStateLabel(state) }}</option>
      </select>
    </PrksField>
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('projects.detail.purpose')" :for-id="`${uid}-purpose`">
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
    <PrksField
      v-slot="{ labelledBy, describedBy }"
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
    <PrksField
      v-slot="{ labelledBy, describedBy }"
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
    <div class="prks-project-form__actions">
      <PrksButton
        id="prks-project-overview-save"
        type="submit"
        variant="primary"
        size="sm"
        :busy="busy"
        :busy-label="t('common.status.saving')"
      >
        {{ t('common.action.save') }}
      </PrksButton>
      <PrksButton variant="ghost" size="sm" :disabled="busy" @click="emit('done')">
        {{ t('common.action.cancel') }}
      </PrksButton>
    </div>
    <PrksEditStatus :status="status" />
  </form>
</template>
