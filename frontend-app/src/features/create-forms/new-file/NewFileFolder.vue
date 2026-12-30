<script setup lang="ts">
import { t } from '../../../i18n'
import { computed, nextTick, ref } from 'vue'
import PrksButton from '../../../components/PrksButton.vue'
import { folderTitleConflicts } from '../folder-rules'
import { sameSpelling } from '../../name-filter'
import PrksIcon from '../../../components/PrksIcon.vue'
import ParentOptionLabel from '../ParentOptionLabel.vue'
import { ancestorPath, parentOptions, type ParentOption } from '../parent-options'
import { fieldValue, setFieldValue } from '../dom'
import { lookOf } from '../../looks/looks'
import { inCatalogue, useHeldChoice } from '../held-choice'
import { useInlineCombobox } from './combobox'
import { canonicalUncategorizedFolder, folderChoiceFor, FOLDER_NOT_PICKED } from './folder'
import { alertMessage, loadList, runtime, type FolderRow } from './runtime'
import { useNewFileState } from './state'

const state = useNewFileState()

const rows = ref<ParentOption<FolderRow>[]>([])

const selectedPath = ref('')
const typedTitle = ref('')
const canCreate = computed(() => {
  const title = typedTitle.value
  return !!title && !sameSpelling(title, t('createForms.newFile.uncategorized'))
    && !folderTitleConflicts(title, state.folders.value, '')
})
const currentRow = ref<string | null>(null)

function folderName(folder: FolderRow): string {
  return String(folder.title || folder.id)
}

function render(): void {
  const all = state.folders.value
  let catalogue = all
  // Keep the server default searchable, but never duplicate a real destination.
  if (!canonicalUncategorizedFolder(all)) {
    catalogue = [{ id: '', title: t('createForms.newFile.uncategorized') }, ...all]
  }
  // A committed label is not a filter. Keep Enter on the current destination
  // while letting the user browse alternatives without erasing the selection.
  const current = isCommitted() ? fieldValue('work-folder-id') : null
  const query = current == null || (current && !inCatalogue(all, current)) ? fieldValue('work-folder-search') : ''
  const options = parentOptions(catalogue, query, folderName, { limit: catalogue.length })
  const selected = options.findIndex(row => row.item.id === current)
  if (selected > 0) options.unshift(...options.splice(selected, 1))
  currentRow.value = current
  rows.value = options
  combobox.shown()
}

const actionRow = ref<HTMLElement | null>(null)

const held = useHeldChoice('work-folder-search', {
  read: () => (isCommitted()
    ? { id: fieldValue('work-folder-id'), label: fieldValue('work-folder-search'), isDefault: state.folderDefault.value, path: selectedPath.value }
    : null),
  restore: choice => choose(choice.id, choice.label, choice.isDefault, choice.path),
  required: true,
  within: focused => !!actionRow.value?.contains(focused),
})

const combobox = useInlineCombobox('work-folder-search', 'folder-results', { onOpen: render, onEscape: held.putBack })

function choose(id: string, label: string, isDefault: boolean, path = ''): void {
  typedTitle.value = ''
  selectedPath.value = path
  setFieldValue('work-folder-id', id)
  setFieldValue('work-folder-search', label)
  state.folderDefault.value = isDefault
  state.errors.folder = ''
}

function pick(row: ParentOption<FolderRow>): void {
  const id = row.item.id
  choose(id, row.name, !id, row.path)
  held.picked()
  combobox.hide()
}

function onFocus(): void {
  held.onFocus()
  render()
}

function onInput(): void {
  typedTitle.value = fieldValue('work-folder-search').trim()
  selectedPath.value = ''
  // Free text is a query, never a choice.
  setFieldValue('work-folder-id', '')
  state.folderDefault.value = false
  state.errors.folder = ''
  render()
}

/** A choice is a picked folder or the explicit default; typed text is not. */
function isCommitted(): boolean {
  return !!fieldValue('work-folder-id').trim() || state.folderDefault.value
}

/** Field-local check, the same rule and copy Create applies. */
function validate(): void {
  if (isCommitted() || !fieldValue('work-folder-search').trim()) return
  state.errors.folder = FOLDER_NOT_PICKED()
}

function onBlur(): void {
  const opening = state.currentOpening()
  combobox.onBlur()
  held.onBlur(() => {
    if (state.isOpening(opening)) validate()
  })
}

/** Shows `folderId`, or the default destination when it is empty. */
function applyFolder(folderId: string): void {
  const folders = state.folders.value
  const choice = folderChoiceFor(folderId, folders, folderName)
  const row = folders.find(folder => folder.id === choice.id)
  const path = row?.parent_id ? ancestorPath(row, new Map(folders.map(f => [f.id, f])), folderName) : ''
  choose(choice.id, choice.label, choice.isDefault, path)
}

/** True while this opening's folder create runs: a repeat press is ignored. */
const creating = ref(false)

async function quickCreate(): Promise<void> {
  if (creating.value || !canCreate.value) return
  // The typed name is the choice now.
  held.drop()
  const title = typedTitle.value
  // A keyboard press keeps focus on this action, which unmounts once the create settles.
  const fromAction = document.activeElement instanceof Element && !!document.activeElement.closest('.prks-file-create-folder')
  creating.value = true
  const w = runtime()
  // A create that outlives its opening must never touch the next form.
  const opening = state.currentOpening()
  const stillApplies = () => state.isOpening(opening)
  const done = (async () => {
    try {
      // The canonical create boundary owns the offline guard and the Folder
      // coherence hook, so this surface cannot reopen either gap.
      let newId: string
      try {
        if (typeof w.createFolder !== 'function') throw new Error(t('createForms.folder.createFailed'))
        newId = await w.createFolder(title, 'Quick created via upload') // i18n-exempt: stored as the folder description
      } catch (error) {
        if (stillApplies() && w.prksOfflineWasGuardRefusal?.(error) !== true) {
          await alertMessage((error instanceof Error && error.message) || t('createForms.folder.createFailed'), t('common.dialogTitle.couldNotSave'))
        }
        return
      }
      const folders = await loadList(w.fetchFolders)
      if (!stillApplies()) return
      state.folders.value = folders
      // The user may have moved on to another query or picked a destination.
      if (typedTitle.value !== title || isCommitted()) {
        if (combobox.open.value && document.activeElement === document.getElementById('work-folder-search')) render()
        return
      }
      choose(newId, title, false)
      held.picked()
      combobox.hide()
    } finally {
      if (stillApplies()) {
        creating.value = false
        if (fromAction) {
          void nextTick(() => {
            const now = document.activeElement
            if (stillApplies() && (!now || now === document.body)) document.getElementById('work-folder-search')?.focus()
          })
        }
      }
    }
  })()
  // Create File waits for this. A failed create leaves the Folder
  // uncommitted, which validation then reports on the field, so the task
  // itself never refuses the save.
  void state.trackQuickCreate(done.then(() => true, () => true))
  await done
}

/** Opening reset: a create from the last opening no longer holds the button. */
function reset(): void {
  held.drop()
  typedTitle.value = ''
  creating.value = false
  combobox.hideNow()
}

defineExpose({ applyFolder, isCommitted, reset, close: combobox.close })
</script>

<template>
  <div class="prks-field">
    <label for="work-folder-search">{{ t('createForms.newFile.folder') }} <span class="prks-field__required" aria-hidden="true">{{ t('common.required') }}</span></label>
    <div ref="actionRow" class="prks-file-destination tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
      <div class="tag-add-shell__field">
        <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
        <input
          id="work-folder-search"
          type="text"
          class="tag-add-shell__input"
          :placeholder="t('createForms.newFile.uncategorized')"
          autocomplete="off"
          aria-required="true"
          aria-describedby="work-folder-error work-folder-path"
          :aria-invalid="state.errors.folder ? 'true' : undefined"
          :data-prks-folder-default="state.folderDefault.value ? '1' : undefined"
          @focus="onFocus"
          @click="!combobox.open.value && onFocus()"
          @input="onInput"
          @blur="onBlur"
        >
      </div>
      <input id="work-folder-id" type="hidden">
      <PrksButton
        v-if="canCreate"
        class="prks-file-create-folder"
        :compact-label="rows.length ? t('createForms.newFile.createFolderNamed', { title: typedTitle }) : undefined"
        variant="ghost"
        icon="folder-plus"
        :busy="creating"
        :busy-label="rows.length ? undefined : t('createForms.folder.creating')"
        @mousedown.prevent
        @click="quickCreate"
        @blur="onBlur"
      ><span>{{ t('createForms.newFile.createFolderNamed', { title: typedTitle }) }}</span></PrksButton>
      <div
        id="folder-results"
        class="combobox-results combobox-results--tag-panel"
        :class="{ hidden: combobox.hidden.value, 'is-open': combobox.open.value }"
      >
        <div v-if="rows.length === 0 && !canCreate" class="result-item no-results">{{ t('common.noResults') }}</div>
        <div
          v-for="row in rows"
          :key="row.item.id"
          class="result-item"
          :aria-current="row.item.id === currentRow ? 'true' : undefined"
          @mousedown.left.prevent="pick(row)"
        >
          <ParentOptionLabel :name="row.name" :path="row.path" icon="folder" v-bind="lookOf(row.item)" />
          <PrksIcon v-if="row.item.id === currentRow" class="prks-current-option" name="check" size="nav" />
        </div>
      </div>
    </div>
    <p id="work-folder-path" class="prks-field__help" :class="{ hidden: !selectedPath }">{{ selectedPath }}</p>
    <p
      id="work-folder-error"
      class="folder-field-error"
      :class="{ hidden: !state.errors.folder }"
      data-prks-field-error="work-folder"
      role="alert"
    >{{ state.errors.folder }}</p>
  </div>
</template>
