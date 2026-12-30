<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { lookOf } from '../looks/looks'
import ParentOptionLabel from './ParentOptionLabel.vue'
import { parentOptions, type ParentOption } from './parent-options'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { useDialogLifecycle, type DialogOpening } from '../../modal/dialogs'
import { useComboboxPanel } from './combobox-panel'
import { fieldValue, setFieldValue } from './dom'
import { inCatalogue, useHeldChoice } from './held-choice'
import { finishFolderCreate, type FolderDraft, type PendingAttach } from './folder-effects'
import { folderTitleConflicts, untitledFolderTitle, type FolderTitleRow } from './folder-rules'
import { createFolderSaveGate } from './folder-save'
import { serverRuleRefusal } from './server-rules'
import { bindComboboxKeys, createSubmitKeyHandler, focusField, focusInitialField, markComboboxRendered } from './keyboard'

interface FolderWindow {
  fetchFolders?: () => Promise<FolderTitleRow[] | null>
  createFolder?: (title: string, description: string, options: { parent_id: string | null }) => Promise<string>
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  prksOfflineWasGuardRefusal?: (error: unknown) => boolean
  prksGetFocusedTabContext?: () => unknown
  prksFocusedRouteRecord?: () => { name?: string; params?: Record<string, string> } | null
  prksFocusedEntity?: (type: string) => { id?: unknown; title?: unknown } | null
}

const folderError = ref<string | null>(null)
const untitledTitle = ref(untitledFolderTitle([], ''))
const descriptionError = ref<string | null>(null)
const parentPath = ref('')
const parentError = ref<string | null>(null)
const folderBusy = ref(false)
const folderBlocked = ref(false)
const folderLabel = computed(() => (folderBusy.value ? t('createForms.folder.creating') : t('createForms.folder.save')))
const parentRows = ref<ParentOption<FolderTitleRow>[]>([])
const parentId = ref('')
const { hidden: parentHidden, open: parentOpen, show: showParent, hide: hideParent, hideNow: hideParentNow } =
  useComboboxPanel()

let folders: FolderTitleRow[] = []
const gate = createFolderSaveGate()


function runtime(): FolderWindow {
  return window as unknown as FolderWindow
}

function attachWindow(): { __prksPendingWorkFolderAttach?: PendingAttach | null } {
  return window as unknown as { __prksPendingWorkFolderAttach?: PendingAttach | null }
}

function readDraft(): FolderDraft {
  return {
    title: fieldValue('folder-title'),
    description: fieldValue('folder-description'),
    parentId: fieldValue('folder-parent-id'),
  }
}

function applyChrome(): void {
  const draft = readDraft()
  untitledTitle.value = untitledFolderTitle(folders, draft.parentId)
  const duplicate = folderTitleConflicts(draft.title, folders, draft.parentId)
  folderError.value = duplicate ? t('createForms.folder.titleConflict') : serverRuleRefusal('CREATE_FOLDER', { title: draft.title.trim() })
  descriptionError.value = serverRuleRefusal('CREATE_FOLDER', { description: draft.description.trim() })
  const block = !!folderError.value || !!descriptionError.value || folderBusy.value
  folderBlocked.value = block
  const button = document.getElementById('save-folder-btn')
  if (button instanceof HTMLButtonElement) {
    button.disabled = block
    if (folderBusy.value) button.setAttribute('aria-busy', 'true')
    else button.removeAttribute('aria-busy')
    button.textContent = folderLabel.value
  }
  const title = document.getElementById('folder-title')
  if (title) {
    if (folderError.value) title.setAttribute('aria-invalid', 'true')
    else title.removeAttribute('aria-invalid')
  }
}

/** Shows `choice` in the Parent field. */
function setParent(choice: { id: string; name: string; path: string }): void {
  setFieldValue('folder-parent-id', choice.id)
  setFieldValue('folder-parent-search', choice.name)
  parentPath.value = choice.path
  parentError.value = null
  applyChrome()
}

const heldParent = useHeldChoice('folder-parent-search', {
  read: () => {
    const id = fieldValue('folder-parent-id').trim()
    return id ? { id, name: fieldValue('folder-parent-search'), path: parentPath.value } : null
  },
  restore: setParent,
})

function renderParents(): void {
  const id = parentId.value = fieldValue('folder-parent-id')
  parentRows.value = parentOptions(folders, inCatalogue(folders, id) ? '' : fieldValue('folder-parent-search'), folder =>
    String(folder.title || t('createForms.folder.fallbackName')), { pickedId: id },
  )
  showParent()
  markComboboxRendered('folder-parent-search', nextTick())
}

function parentNotPicked(): boolean {
  return !!fieldValue('folder-parent-search').trim() && !fieldValue('folder-parent-id').trim()
}

function bindParentKeys(): void {
  bindComboboxKeys('folder-parent-search', 'folder-parent-results', {
    onOpen: renderParents,
    onEscape: closeParentList,
  })
}

onMounted(bindParentKeys)

function onTitleInput(): void {
  applyChrome()
}

function onParentFocus(): void {
  cancelBlurCollapse()
  bindParentKeys()
  heldParent.onFocus()
  renderParents()
}

function clearParent(): void {
  cancelBlurCollapse()
  setFieldValue('folder-parent-id', '')
  heldParent.drop()
  setFieldValue('folder-parent-search', '')
  focusField('folder-parent-search')
  onParentInput()
}

function onParentInput(): void {
  parentPath.value = ''
  parentError.value = null
  setFieldValue('folder-parent-id', '')
  renderParents()
  applyChrome()
}

/** The blur collapse waits for a row's mousedown; a refocus must cancel it. */
let blurTimer: number | null = null

function cancelBlurCollapse(): void {
  if (blurTimer == null) return
  window.clearTimeout(blurTimer)
  blurTimer = null
}

function onParentBlur(): void {
  cancelBlurCollapse()
  blurTimer = window.setTimeout(() => {
    blurTimer = null
    hideParent()
  }, 200)
  heldParent.onBlur(() => {
    parentError.value = parentNotPicked() ? t('createForms.folder.parentNotPicked') : null
  })
}

function pickParent(row: ParentOption<FolderTitleRow>): void {
  setParent({ id: String(row.item.id || ''), name: row.name, path: row.path })
  heldParent.picked()
  hideParentNow()
}

let validationEpoch = 0

async function refreshValidation(): Promise<void> {
  const epoch = ++validationEpoch
  try {
    const rows = await runtime().fetchFolders?.()
    if (epoch !== validationEpoch) return
    folders = Array.isArray(rows) ? rows : []
  } catch {
    if (epoch !== validationEpoch) return
    folders = []
  }
  if (parentOpen.value) renderParents()
  applyChrome()
}

function releaseSave(): void {
  folderBusy.value = false
  applyChrome()
}

function onSave(): void {
  applyChrome()
  if (folderError.value) {
    focusField('folder-title')
    return
  }
  if (descriptionError.value) {
    focusField('folder-description')
    return
  }
  if (parentNotPicked()) {
    parentError.value = t('createForms.folder.parentNotPicked')
    focusField('folder-parent-search')
    return
  }
  const w = runtime()
  void gate.save({
    modal: () => {
      const el = document.getElementById('folder-modal')
      return el instanceof HTMLElement ? el : null
    },
    buttonDisabled: () => {
      const button = document.getElementById('save-folder-btn')
      return button instanceof HTMLButtonElement ? button.disabled : false
    },
    setBusy: (busy) => {
      folderBusy.value = busy
      applyChrome()
    },
    readDraft: () => {
      const draft = readDraft()
      return draft.title.trim() ? draft : { ...draft, title: untitledTitle.value }
    },
    createFolder: (title, description, parentId) => {
      if (typeof w.createFolder !== 'function') return Promise.reject(new Error(t('createForms.folder.createFailed')))
      return w.createFolder(title, description, { parent_id: parentId })
    },
    alert: async (message, title) => {
      await w.prksAlertMessage?.(message, title)
    },
    guardRefusal: (error) => w.prksOfflineWasGuardRefusal?.(error) === true,
    revalidate: () => applyChrome(),
    owner: () => w.prksGetFocusedTabContext?.() ?? null,
    pendingAttach: () => attachWindow().__prksPendingWorkFolderAttach ?? null,
    afterCreate: (id, owner, still, pending, title) =>
      finishFolderCreate(id, owner, still, pending, title.trim() || untitledTitle.value),
  })
}

const onKeydown = createSubmitKeyHandler(['folder-title'], onSave)

function focusInitial(): void {
  focusInitialField('folder-title')
}

/** A closed dialog drops its draft, so the next New Folder starts blank (#373). */
function resetFields(): void {
  parentPath.value = ''
  validationEpoch += 1
  cancelBlurCollapse()
  heldParent.drop()
  setFieldValue('folder-title', '')
  setFieldValue('folder-description', '')
  setFieldValue('folder-parent-search', '')
  setFieldValue('folder-parent-id', '')
  parentError.value = null
  hideParentNow()
  applyChrome()
}

/** Escape's inner layer: closes an open parent list. True when one was open. */
function closeParentList(): boolean {
  if (!parentOpen.value) return false
  cancelBlurCollapse()
  heldParent.putBack()
  hideParentNow()
  return true
}

/** The Folder on the focused page, as New File takes its Folder. */
function openFolder(): { id: string; title: string } | null {
  const w = runtime()
  const route = w.prksFocusedRouteRecord?.()
  const folder = route?.name === 'folder-detail' ? w.prksFocusedEntity?.('folder') : null
  if (!folder?.id || String(folder.id) !== route?.params?.folderId) return null
  return { id: String(folder.id), title: String(folder.title || t('createForms.folder.fallbackName')) }
}

/**
 * A new opening. A dismissed save may still await its durable create; this
 * opening owns the same button, not that save's busy state. A Work's "New
 * folder" attach belongs to the one opening it was made for: the first
 * opening stamps it, and any later one (the Add menu after a cancel) finds a
 * stamp that is not its own and drops it. The parent stays as that attach
 * left it, and is the open Folder, if any, otherwise.
 */
function opened(opening: DialogOpening): void {
  releaseSave()
  const w = attachWindow()
  const pending = w.__prksPendingWorkFolderAttach
  const stamp = String(opening.generation)
  if (pending && typeof pending === 'object') {
    if (pending.modalOpening == null) pending.modalOpening = stamp
    else if (pending.modalOpening !== stamp) w.__prksPendingWorkFolderAttach = null
  }
  if (!w.__prksPendingWorkFolderAttach) {
    const parent = openFolder()
    setFieldValue('folder-parent-search', parent?.title ?? '')
    setFieldValue('folder-parent-id', parent?.id ?? '')
  }
  void refreshValidation()
}

useDialogLifecycle({ opened, focusInitial, closed: resetFields, dismissInnerLayer: closeParentList })

// Classic Folder callers refresh the title check after a Folder change.
onMounted(() => {
  window.prksRefreshFolderModalValidation = refreshValidation
})

onBeforeUnmount(() => {
  validationEpoch += 1
  cancelBlurCollapse()
  if (window.prksRefreshFolderModalValidation === refreshValidation) delete window.prksRefreshFolderModalValidation
})
</script>

<template>
  <div class="form-pane" @keydown="onKeydown">
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.title')" for-id="folder-title" :help="t('createForms.folder.titleHelp', { title: untitledTitle })" :error="folderError">
      <input
        id="folder-title"
        type="text"
        :placeholder="t('createForms.folder.titlePlaceholder')"
        autocomplete="off"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="folderError ? 'true' : undefined"
        @input="onTitleInput"
      >
    </PrksField>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('createForms.folder.parent')"
      for-id="folder-parent-search"
      :help="t('createForms.folder.parentHelp')"
      :also-described-by="parentPath ? 'folder-parent-place' : undefined"
      :error="parentError"
    >
      <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
        <div class="tag-add-shell__field">
          <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
          <input
            id="folder-parent-search"
            class="tag-add-shell__input"
            type="text"
            :placeholder="t('createForms.folder.parentPlaceholder')"
            autocomplete="off"
            :aria-label="t('createForms.folder.parentSearch')"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
            :aria-invalid="parentError ? 'true' : undefined"
            @focus="onParentFocus"
            @click="!parentOpen && onParentFocus()"
            @input="onParentInput"
            @blur="onParentBlur"
          >
          <PrksButton
            class="prks-parent-clear"
            variant="ghost"
            icon="x"
            :compact-label="t('createForms.folder.clearParent')"
            @mousedown.prevent
            @click="clearParent"
          />
        </div>
        <input id="folder-parent-id" type="hidden">
        <div
          id="folder-parent-results"
          class="combobox-results combobox-results--tag-panel"
          :class="{ hidden: parentHidden, 'is-open': parentOpen }"
        >
          <div v-if="parentRows.length === 0" class="result-item no-results">{{ t('createForms.folder.noResults') }}</div>
          <div
            v-for="row in parentRows"
            :key="row.item.id"
            class="result-item"
            :aria-current="parentId && row.item.id === parentId ? 'true' : undefined"
            @mousedown.left.prevent="pickParent(row)"
          >
            <ParentOptionLabel :name="row.name" :path="row.path" icon="folder" v-bind="lookOf(row.item)" />
            <PrksIcon v-if="parentId && row.item.id === parentId" class="prks-current-option" name="check" size="nav" />
          </div>
        </div>
      </div>
      <p v-if="parentPath" id="folder-parent-place" class="prks-field__help">{{ t('createForms.parent.place', { path: parentPath }) }}</p>
    </PrksField>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('common.field.description')"
      for-id="folder-description"
      :error="descriptionError"
    >
      <textarea
        id="folder-description"
        :placeholder="t('common.field.optionalDescription')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="descriptionError ? 'true' : undefined"
        @input="applyChrome"
      ></textarea>
    </PrksField>
  </div>
  <Teleport defer to="#folder-modal-footer">
    <!--
      Native button on purpose. PrksButton ignores a click while its last
      rendered busy or disabled prop is still set, so a same-turn
      reopen-and-save (the folder opening guard) would be swallowed.
      Person, Group, and Playlist use PrksButton; they do not have that guard.
    -->
    <button
      id="save-folder-btn"
      type="button"
      class="prks-btn prks-btn--primary"
      :disabled="folderBlocked"
      :aria-busy="folderBusy ? 'true' : undefined"
      @click="onSave"
    >{{ folderLabel }}</button>
  </Teleport>
</template>
