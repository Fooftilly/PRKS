<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksField from '../../components/PrksField.vue'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { folderTitleConflicts, type FolderTitleRow } from '../create-forms/folder-rules'
import { serverRuleRefusal } from '../create-forms/server-rules'
import { detailEditOwnerKey, useDetailEditLeave } from '../detail-edit-leave'
import { readOnly } from '../library-role/role'
import type { FolderDetailRecord } from './types'

const props = defineProps<{
  folder: FolderDetailRecord
  generation: number
  tabId: string
}>()
const emit = defineEmits<{ done: [] }>()

const owner = inject(detailEditOwnerKey, null)
const uid = `prks-folder-edit-${encodeURIComponent(props.tabId)}`
const folderId = props.folder.id
const parentId = String(props.folder.source.parent_id ?? '')
const opened = reactive({ title: props.folder.title, description: props.folder.description })
const draft = reactive({ ...opened })
const rows = ref<FolderTitleRow[]>([])
const titleInput = ref<HTMLInputElement | null>(null)
const busy = ref(false)
const blank = ref(false)
const status = ref<EditStatus | null>(null)

const titleError = computed(() => {
  const title = draft.title.trim()
  if (!title) return blank.value ? t('folders.edit.titleRequired') : ''
  if (title === opened.title) return ''
  if (folderTitleConflicts(title, rows.value.filter((row) => row.id !== folderId), parentId)) {
    return t('createForms.folder.titleConflict')
  }
  return serverRuleRefusal('SET_FOLDER_FIELD', { field: 'title', value: title }) ?? ''
})
const descriptionError = computed(
  () => serverRuleRefusal('SET_FOLDER_FIELD', { field: 'description', value: draft.description.trim() }) ?? '',
)

const changed = (): boolean =>
  draft.title !== opened.title || draft.description !== opened.description
const leave = useDetailEditLeave('folderEditing', changed, () => t('folders.edit.discard', { title: opened.title }))

function setEditing(on: boolean): void {
  if (owner?.ui) owner.ui.folderEditing = on
}
// A quiet refresh of the page starts a new route generation, which clears the flag of this pane.
watch(
  () => props.generation,
  () => {
    setEditing(true)
    leave.sync()
  },
  { immediate: true },
)
watch([draft, opened], leave.sync, { flush: 'sync' })
watch(readOnly, (on) => {
  if (on && !changed()) emit('done')
})
let mounted = true
onBeforeUnmount(() => {
  mounted = false
  setEditing(false)
})

onMounted(async () => {
  titleInput.value?.focus()
  titleInput.value?.select()
  rows.value = (await window.fetchFolders?.()) ?? []
})

async function cancel(): Promise<void> {
  if (busy.value || !(await leave.confirmDiscard())) return
  emit('done')
}

async function save(): Promise<void> {
  if (busy.value) return
  blank.value = !draft.title.trim()
  if (titleError.value) return titleInput.value?.focus()
  if (descriptionError.value) return
  const next = { title: draft.title.trim(), description: draft.description.trim() }
  const updates: Partial<typeof next> = {}
  if (next.title !== opened.title) updates.title = next.title
  if (next.description !== opened.description.trim()) updates.description = next.description
  if (!Object.keys(updates).length) return emit('done')
  status.value = null
  busy.value = true
  try {
    await window.patchFolder?.(folderId, updates, { shown: { ...opened } })
  } catch (error) {
    const { code, field, current, message } = (error ?? {}) as {
      code?: string; field?: 'title' | 'description'; current?: string; message?: string
    }
    const elsewhere = code === 'changed_elsewhere' && !!field && typeof current === 'string'
    if (elsewhere) opened[field] = current
    status.value = {
      kind: elsewhere ? 'conflict' : 'error',
      message: message || (() => t('folders.edit.failed')),
    }
    busy.value = false
    await nextTick()
    titleInput.value?.focus()
    return
  }
  Object.assign(opened, draft)
  // This pane is refreshed too, and the fields close on the new text. After
  // leaving, the flag belongs to the editor of another folder.
  if (mounted) setEditing(false)
  await window.prksShowFolderEdit?.(folderId, updates.title)
  emit('done')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    void cancel()
  } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    void save()
  }
}
</script>

<template>
  <form class="folder-heading-editor form-pane" data-prks-role="folder-heading-editor" @submit.prevent="save" @keydown="onKeydown">
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.name')" :for-id="`${uid}-title`" :error="titleError">
      <input
        :id="`${uid}-title`"
        ref="titleInput"
        v-model="draft.title"
        type="text"
        class="folder-heading-editor__title"
        autocomplete="off"
        aria-required="true"
        :readonly="busy"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="titleError ? 'true' : undefined"
      />
    </PrksField>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('common.field.description')"
      :for-id="`${uid}-description`"
      :error="descriptionError"
    >
      <textarea
        :id="`${uid}-description`"
        v-model="draft.description"
        rows="2"
        :readonly="busy"
        :placeholder="t('common.field.optionalDescription')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="descriptionError ? 'true' : undefined"
      ></textarea>
    </PrksField>
    <PrksEditStatus :status="status" />
    <div class="folder-heading-editor__actions">
      <span class="meta-row">{{ t('folders.edit.hint') }}</span>
      <PrksButton :disabled="busy" @click="cancel">{{ t('common.action.cancel') }}</PrksButton>
      <PrksButton
        type="submit" data-prks-edit variant="primary" icon="check" :busy="busy" :busy-label="t('common.status.saving')"
        :disabled="!!titleError || !!descriptionError"
      >{{ t('common.action.save') }}</PrksButton>
    </div>
  </form>
</template>

<style scoped>
.folder-heading-editor {
  display: grid;
  gap: var(--space-sm);
  width: 100%;
}
.folder-heading-editor :is(input, textarea) {
  outline-offset: -2px;
}
.folder-heading-editor .folder-heading-editor__title {
  min-height: 44px;
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
}
.folder-heading-editor :deep(.field-error:empty),
.folder-heading-editor :deep(.prks-edit-status:empty) {
  display: none;
}
.folder-heading-editor__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-sm);
}
.folder-heading-editor__actions .meta-row {
  margin: 0 auto 0 0;
}
@media (max-width: 600px) {
  .folder-heading-editor__actions .meta-row {
    display: none;
  }
}
</style>
