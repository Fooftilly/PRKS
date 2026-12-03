<script setup lang="ts">
/**
 * The Workspaces dialog body: save the current layout under a name, then
 * open, update, rename, duplicate, archive, restore or delete saved workspaces.
 *
 * ModalHost renders it as the body of the `#workspaces-modal` ModalDialog.
 * The tab-strip Workspaces button and the command palette open it. It also
 * owns the global next/previous workspace shortcut.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { focusField } from '../create-forms/keyboard'
import {
  browserNamedWorkspaceStore,
  cycleNamedWorkspace,
  cycleShortcutDirection,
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
const activeItems = computed(() => items.value.filter((item) => !item.archived))
const archivedItems = computed(() => items.value.filter((item) => item.archived))
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const cycleKeys = isMac ? '⌘⌥] and ⌘⌥[' : 'Ctrl+Alt+] and Ctrl+Alt+['
const name = ref('')
const nameError = ref('')
const saving = ref(false)
const listError = ref('')
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function refresh(): void {
  items.value = store.list()
  labelOpenButton()
}

function labelOpenButton(): void {
  const button = document.getElementById(OPEN_BUTTON_ID)
  if (!button) return
  const active = items.value.find((item) => item.active)
  const label = active ? `Saved workspaces (open: ${active.name})` : 'Saved workspaces'
  button.setAttribute('aria-label', label)
  button.setAttribute('title', label)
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

async function saveNew(): Promise<void> {
  if (saving.value) return
  saving.value = true
  const attempted = name.value
  try {
    const result = await store.saveCurrent(attempted)
    // A name typed while the save ran is a new draft: the result is not about it.
    const current = name.value === attempted
    if (current) nameError.value = failed(result, attempted)
    if (!result.ok) {
      if (current) focusField(NAME_ID)
      return
    }
    if (current) name.value = ''
    listError.value = ''
  } finally {
    saving.value = false
  }
}

function onNameKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.isComposing || event.defaultPrevented || event.repeat) return
  event.preventDefault()
  void saveNew()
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
  listError.value = failed(await store.updateWithCurrent(item.id))
}

async function renameItem(item: NamedWorkspaceSummary): Promise<void> {
  const next = await window.prksPromptTextDialog?.({ title: 'Rename workspace', defaultValue: item.name, okLabel: 'Rename' })
  if (next == null || next === item.name) return
  listError.value = failed(await store.rename(item.id, next), next)
}

async function duplicateItem(item: NamedWorkspaceSummary): Promise<void> {
  const suggested = duplicateName(
    item.name,
    items.value.map((other) => other.name),
  )
  const next = await window.prksPromptTextDialog?.({ title: 'Duplicate workspace', defaultValue: suggested, okLabel: 'Duplicate' })
  if (next == null) return
  listError.value = failed(await store.duplicate(item.id, next), next)
}

async function setArchived(item: NamedWorkspaceSummary, archived: boolean): Promise<void> {
  listError.value = failed(await store.setArchived(item.id, archived))
  // The row and its focused button moved to the other list.
  await nextTick()
  focusField(NAME_ID)
}

async function deleteItem(item: NamedWorkspaceSummary): Promise<void> {
  const confirmed = await window.prksConfirmDestructive?.({
    title: 'Delete workspace?',
    message: `Delete the saved workspace “${item.name}”? The tabs open now stay open.`,
    confirmLabel: 'Delete workspace',
  })
  if (!confirmed) return
  listError.value = failed(await store.remove(item.id))
  // The row and its focused button are gone.
  await nextTick()
  focusField(NAME_ID)
}

let unsubscribe = (): void => {}
let boundButton: HTMLElement | null = null

function typingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return !!target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .CodeMirror')
}

function dialogOpen(): boolean {
  return !!(
    window.prksAnyModalOpen?.() ||
    window.prksIsModalConfirmOpen?.() ||
    window.prksIsModalUnsavedConfirmOpen?.() ||
    document.querySelector('[aria-modal="true"]:not([hidden]):not(.hidden)')
  )
}

function onShortcut(event: KeyboardEvent): void {
  const direction = cycleShortcutDirection(event)
  if (!direction || event.defaultPrevented || event.repeat || event.isComposing) return
  if (typingTarget(event.target) || dialogOpen()) return
  event.preventDefault()
  void cycle(direction)
}

function cycle(direction: 1 | -1): Promise<unknown> {
  return cycleNamedWorkspace(direction, store, props.switchDeps)
}

onMounted(() => {
  window.prksOpenWorkspacesDialog = open
  window.prksSwitchNamedWorkspace = (id: string) => switchToNamedWorkspace(id, props.switchDeps)
  window.prksCycleNamedWorkspace = cycle
  document.addEventListener('keydown', onShortcut)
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
  if (window.prksCycleNamedWorkspace === cycle) delete window.prksCycleNamedWorkspace
  document.removeEventListener('keydown', onShortcut)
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
      <PrksButton id="prks-workspace-save" variant="primary" :busy="saving" busy-label="Saving…" @click="saveNew">Save workspace</PrksButton>
    </div>

    <h4 id="prks-workspaces-list-heading" class="prks-workspaces__heading">Saved workspaces</h4>
    <PrksInlineMessage v-if="listError" tone="error" status>{{ listError }}</PrksInlineMessage>
    <PrksState
      v-if="!activeItems.length"
      kind="empty"
      :message="
        archivedItems.length
          ? 'Every saved workspace is archived. Restore one below, or name the layout you have open.'
          : 'No saved workspaces yet. Name the layout you have open to come back to it later.'
      "
    />
    <ul v-else class="prks-workspaces__list" aria-labelledby="prks-workspaces-list-heading">
      <li v-for="item in activeItems" :key="item.id" class="prks-workspaces__row" :data-workspace-id="item.id">
        <button
          type="button"
          class="prks-list-row prks-workspaces__open"
          :aria-label="`Open workspace ${item.name}`"
          :aria-current="item.active ? 'true' : undefined"
          @click="openItem(item)"
        >
          <span class="prks-workspaces__name">{{ item.name }}</span>
          <span class="prks-workspaces__meta">
            <span v-if="item.active" class="prks-workspaces__current">Open now · </span>{{ savedLabel(item) }}
          </span>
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
          <PrksButton variant="ghost" size="sm" :aria-label="`Archive ${item.name}`" @click="setArchived(item, true)">
            Archive
          </PrksButton>
          <PrksButton variant="quiet-danger" size="sm" :aria-label="`Delete ${item.name}`" @click="deleteItem(item)">
            Delete
          </PrksButton>
        </div>
      </li>
    </ul>
    <p v-if="activeItems.length > 1" class="prks-workspaces__hint">{{ cycleKeys }} switch between saved workspaces.</p>

    <details v-if="archivedItems.length" class="prks-workspaces__archived">
      <summary>Archived ({{ archivedItems.length }})</summary>
      <ul class="prks-workspaces__list" aria-label="Archived workspaces">
        <li v-for="item in archivedItems" :key="item.id" class="prks-workspaces__row" :data-workspace-id="item.id">
          <div class="prks-workspaces__open prks-workspaces__open--static">
            <span class="prks-workspaces__archived-name">{{ item.name }}</span>
            <span class="prks-workspaces__meta">{{ savedLabel(item) }}</span>
          </div>
          <div class="prks-workspaces__actions">
            <PrksButton variant="ghost" size="sm" :aria-label="`Restore ${item.name}`" @click="setArchived(item, false)">
              Restore
            </PrksButton>
            <PrksButton variant="quiet-danger" size="sm" :aria-label="`Delete ${item.name}`" @click="deleteItem(item)">
              Delete
            </PrksButton>
          </div>
        </li>
      </ul>
    </details>
  </div>
</template>

