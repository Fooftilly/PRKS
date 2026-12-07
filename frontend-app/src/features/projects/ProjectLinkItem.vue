<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksField from '../../components/PrksField.vue'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { LINK_ROLES, type LinkRole, type ProjectLink } from '../../api/projects'
import { projectEditingKey } from './editing'
import { linkRoleLabel, linkTargetHref, projectEditorDomId, targetTypeLabel } from './view'

const props = defineProps<{
  link: ProjectLink
  /** A Project-level link has only the `related` role. */
  onQuestion: boolean
}>()

const editing = inject(projectEditingKey)
const open = ref(false)
const busy = ref(false)
/** A pending Remove leaves the draft dirty; only a pending Save does not. */
const saving = ref(false)
const status = ref<EditStatus | null>(null)
const draft = ref({ role: props.link.role as LinkRole, locator: props.link.locator, note: props.link.note })
let opened = { ...draft.value }
type Parked = { draft: typeof draft.value; opened: typeof opened; status: EditStatus | null }
const parkKey = `link:${props.link.id}`
const restored = editing?.unpark(parkKey) as Parked | undefined
if (restored) {
  draft.value = restored.draft
  opened = restored.opened
  status.value = restored.status
  open.value = true
}

const draftGuard = editing?.trackDraft(
  () =>
    open.value &&
    !saving.value &&
    (draft.value.role !== opened.role || draft.value.locator !== opened.locator || draft.value.note !== opened.note),
)
watch([draft, open, saving], () => draftGuard?.sync(), { deep: true })
onMounted(() => draftGuard?.sync())
onBeforeUnmount(() => {
  if (open.value && !busy.value) editing?.park(parkKey, { draft: draft.value, opened, status: status.value } satisfies Parked)
  draftGuard?.release()
})

const href = computed(() => linkTargetHref(props.link))
const formId = projectEditorDomId('link')
const kindLine = computed(() => {
  const parts = [targetTypeLabel(props.link.target.type)]
  if (props.link.target.type === 'question' && props.link.target.project_title) {
    parts.push(t('projects.link.inProject', { project: props.link.target.project_title }))
  }
  if (props.link.locator) parts.push(props.link.locator)
  return parts.join(' · ')
})

function startEdit(): void {
  draft.value = { role: props.link.role, locator: props.link.locator, note: props.link.note }
  opened = { ...draft.value }
  status.value = null
  open.value = true
}

async function save(): Promise<void> {
  if (!editing || busy.value) return
  busy.value = true
  saving.value = true
  const fields = {
    ...(props.onQuestion ? { role: draft.value.role } : {}),
    ...(props.link.target.type === 'work' ? { locator: draft.value.locator.trim() } : {}),
    note: draft.value.note,
  }
  try {
    status.value = await editing.saveLink(props.link, fields)
  } finally {
    busy.value = false
    saving.value = false
  }
  if (!status.value) open.value = false
}

async function remove(): Promise<void> {
  if (!editing || busy.value) return
  busy.value = true
  status.value = await editing.removeLink(props.link)
  busy.value = false
}
</script>

<template>
  <li class="prks-project-link" :data-prks-project-link="link.id">
    <div class="prks-project-link__head">
      <a v-if="href" class="prks-project-link__title" :href="href">{{ link.target.label }}</a>
      <span v-else class="prks-project-link__title">{{ link.target.label }}</span>
      <span class="prks-project-link__kind">{{ kindLine }}</span>
      <span class="prks-project-link__actions">
        <PrksButton v-if="!open" variant="ghost" size="sm" :disabled="busy" @click="startEdit">
          {{ t('common.action.edit') }}
        </PrksButton>
        <PrksButton
          variant="quiet-danger"
          size="sm"
          :disabled="busy"
          :aria-label="t('projects.link.remove')"
          data-prks-role="project-link-remove"
          @click="remove"
        >
          {{ t('common.action.remove') }}
        </PrksButton>
      </span>
    </div>
    <p v-if="link.note && !open" class="prks-project-text prks-project-link__note">{{ link.note }}</p>
    <form v-if="open" class="prks-project-form" @submit.prevent="save">
      <PrksField
        v-if="onQuestion"
        v-slot="{ labelledBy, describedBy }"
        :label="t('projects.link.role')"
        :for-id="`${formId}-role`"
      >
        <select
          :id="`${formId}-role`"
          v-model="draft.role"
          :disabled="busy"
          class="prks-select"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
          <option v-for="role in LINK_ROLES" :key="role" :value="role">{{ linkRoleLabel(role) }}</option>
        </select>
      </PrksField>
      <PrksField
        v-if="link.target.type === 'work'"
        v-slot="{ labelledBy, describedBy }"
        :label="t('projects.link.locator')"
        :for-id="`${formId}-locator`"
        :help="t('projects.link.locatorHelp')"
      >
        <input
          :id="`${formId}-locator`"
          v-model="draft.locator"
          :readonly="busy"
          type="text"
          class="prks-input"
          maxlength="100"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :label="t('projects.link.note')"
        :for-id="`${formId}-note`"
        :help="t('projects.link.noteHelp')"
      >
        <textarea
          :id="`${formId}-note`"
          v-model="draft.note"
          :readonly="busy"
          class="prks-textarea prks-textarea--short"
          maxlength="20000"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        ></textarea>
      </PrksField>
      <div class="prks-project-form__actions">
        <PrksButton type="submit" variant="primary" size="sm" :busy="busy" :busy-label="t('common.status.saving')">
          {{ t('common.action.save') }}
        </PrksButton>
        <PrksButton variant="ghost" size="sm" :disabled="busy" @click="open = false">
          {{ t('common.action.cancel') }}
        </PrksButton>
      </div>
    </form>
    <PrksEditStatus :status="status" />
  </li>
</template>
