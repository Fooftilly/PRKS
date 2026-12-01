<script setup lang="ts">
/**
 * The Workspaces dialog body: save the current layout under a name, then
 * open, update, rename, duplicate or delete saved workspaces.
 *
 * ModalHost renders it as the body of the `#workspaces-modal` ModalDialog.
 * The tab-strip Workspaces button and the command palette open it.
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { focusField } from '../create-forms/keyboard'
import {
  browserNamedWorkspaceStore,
  duplicateName,
  namedWorkspaceErrorMessage,
  switchToNamedWorkspace,
  type NamedWorkspaceStore,
  type NamedWorkspaceSummary,
  type NamedWorkspaceWrite,
  type SwitchDeps,
} from './named'

const props = defineProps<{
  store?: NamedWorkspaceStore
  switchDeps?: SwitchDeps
}>()

const MODAL_ID = 'workspaces-modal'
const NAME_ID = 'prks-workspace-name'
const OPEN_BUTTON_ID = 'prks-workspaces-btn'

const store = props.store ?? browserNamedWorkspaceStore()
const items = ref<NamedWorkspaceSummary[]>([])
const name = ref('')
const nameError = ref('')
const listError = ref('')
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function refresh(): void {
  items.value = store.list()
}

function savedLabel(item: NamedWorkspaceSummary): string {
  const tabs = item.tabCount === 1 ? '1 tab' : `${item.tabCount} tabs`
  return `${tabs} · saved ${dateFormat.format(new Date(item.savedAt))}`
}

function open(): void {
  window.openModal?.(MODAL_ID)
}

function closeDialog(): void {
  if (typeof window.requestModalClose === 'function') window.requestModalClose('save')
  else window.closeModals?.()
}

function failed(result: NamedWorkspaceWrite, attempted = ''): string {
  return result.ok ? '' : namedWorkspaceErrorMessage(result.error, attempted)
}

function saveNew(): void {
  const result = store.saveCurrent(name.value)
  nameError.value = failed(result, name.value)
  if (!result.ok) {
    focusField(NAME_ID)
    return
  }
  name.value = ''
  listError.value = ''
}

function onNameKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.isComposing || event.defaultPrevented || event.repeat) return
  event.preventDefault()
  saveNew()
}

async function openItem(item: NamedWorkspaceSummary): Promise<void> {
  closeDialog()
  await switchToNamedWorkspace(item.id, props.switchDeps)
}

async function updateItem(item: NamedWorkspaceSummary): Promise<void> {
  const confirmed = await window.prksConfirmDialog?.({
    title: 'Update workspace?',
    message: `Replace the layout saved as “${item.name}” with the tabs and panes open now?`,
    confirmLabel: 'Update workspace',
    danger: false,
  })
  if (!confirmed) return
  listError.value = failed(store.updateWithCurrent(item.id))
}

async function renameItem(item: NamedWorkspaceSummary): Promise<void> {
  const next = await window.prksPromptTextDialog?.({ title: 'Rename workspace', defaultValue: item.name, okLabel: 'Rename' })
  if (next == null || next === item.name) return
  listError.value = failed(store.rename(item.id, next), next)
}

async function duplicateItem(item: NamedWorkspaceSummary): Promise<void> {
  const suggested = duplicateName(
    item.name,
    items.value.map((other) => other.name),
  )
  const next = await window.prksPromptTextDialog?.({ title: 'Duplicate workspace', defaultValue: suggested, okLabel: 'Duplicate' })
  if (next == null) return
  listError.value = failed(store.duplicate(item.id, next), next)
}

async function deleteItem(item: NamedWorkspaceSummary): Promise<void> {
  const confirmed = await window.prksConfirmDestructive?.({
    title: 'Delete workspace?',
    message: `Delete the saved workspace “${item.name}”? The tabs open now stay open.`,
    confirmLabel: 'Delete workspace',
  })
  if (!confirmed) return
  listError.value = failed(store.remove(item.id))
  // The row and its focused button are gone.
  await nextTick()
  focusField(NAME_ID)
}

let unsubscribe = (): void => {}
let boundButton: HTMLElement | null = null

onMounted(() => {
  window.prksOpenWorkspacesDialog = open
  window.prksSwitchNamedWorkspace = (id: string) => switchToNamedWorkspace(id, props.switchDeps)
  unsubscribe = store.subscribe(refresh)
  refresh()
  const button = document.getElementById(OPEN_BUTTON_ID)
  if (button) {
    button.addEventListener('click', open)
    boundButton = button
  }
})

onBeforeUnmount(() => {
  unsubscribe()
  boundButton?.removeEventListener('click', open)
  boundButton = null
  if (window.prksOpenWorkspacesDialog === open) delete window.prksOpenWorkspacesDialog
  delete window.prksSwitchNamedWorkspace
})

useDialogLifecycle({
  opened: () => {
    name.value = ''
    nameError.value = ''
    listError.value = ''
    refresh()
  },
  focusInitial: () => focusField(NAME_ID),
})
</script>

<template>
  <div class="form-pane prks-workspaces">
    <div class="prks-workspaces__save">
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        label="Save the open tabs and panes as"
        :for-id="NAME_ID"
        :error="nameError || null"
      >
        <input
          :id="NAME_ID"
          v-model="name"
          type="text"
          maxlength="80"
          autocomplete="off"
          placeholder="e.g. Thesis, Chapter 3"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
          @keydown="onNameKeydown"
        />
      </PrksField>
      <PrksButton id="prks-workspace-save" variant="primary" @click="saveNew">Save workspace</PrksButton>
    </div>

    <h4 id="prks-workspaces-list-heading" class="prks-workspaces__heading">Saved workspaces</h4>
    <PrksInlineMessage v-if="listError" tone="error" status>{{ listError }}</PrksInlineMessage>
    <PrksState
      v-if="!items.length"
      kind="empty"
      message="No saved workspaces yet. Name the layout you have open to come back to it later."
    />
    <ul v-else class="prks-workspaces__list" aria-labelledby="prks-workspaces-list-heading">
      <li v-for="item in items" :key="item.id" class="prks-workspaces__row" :data-workspace-id="item.id">
        <button
          type="button"
          class="prks-list-row prks-workspaces__open"
          :aria-label="`Open workspace ${item.name}`"
          @click="openItem(item)"
        >
          <span class="prks-workspaces__name">{{ item.name }}</span>
          <span class="prks-workspaces__meta">{{ savedLabel(item) }}</span>
        </button>
        <div class="prks-workspaces__actions">
          <PrksButton
            variant="ghost"
            size="sm"
            :aria-label="`Update ${item.name} with the open layout`"
            title="Replace with the tabs and panes open now"
            @click="updateItem(item)"
          >Update</PrksButton>
          <PrksButton variant="ghost" size="sm" :aria-label="`Rename ${item.name}`" @click="renameItem(item)">Rename</PrksButton>
          <PrksButton variant="ghost" size="sm" :aria-label="`Duplicate ${item.name}`" @click="duplicateItem(item)">
            Duplicate
          </PrksButton>
          <PrksButton variant="quiet-danger" size="sm" :aria-label="`Delete ${item.name}`" @click="deleteItem(item)">
            Delete
          </PrksButton>
        </div>
      </li>
    </ul>
  </div>
</template>

