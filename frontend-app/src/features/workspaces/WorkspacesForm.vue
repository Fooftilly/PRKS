<script setup lang="ts">
/**
 * The Workspaces dialog body: save the current layout under a name, then
 * open, update, rename, duplicate, archive, restore or delete saved workspaces.
 *
 * ModalHost renders it as the body of the `#workspaces-modal` ModalDialog.
 * The tab-strip Workspaces button and the command palette open it. It also
 * owns the global next/previous workspace shortcut.
 */
import { useBracketSigns } from '../shortcuts/key-signs'
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { keyHas, nameFilterKey } from '../name-filter'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { focusField } from '../create-forms/keyboard'
import { formatters } from '../../i18n'
import WorkspacePlan from './WorkspacePlan.vue'
import { planText } from './plan'
import {
  backToSavedLayout,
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
const pane = ref<HTMLElement | null>(null)
const NAME_ID = 'prks-workspace-name'
const OPEN_BUTTON_ID = 'prks-workspaces-btn'
const FILTER_ID = 'prks-workspace-filter'

const store = props.store ?? browserNamedWorkspaceStore()
const items = ref<NamedWorkspaceSummary[]>([])
const filter = ref('')
const needle = computed(() => filter.value && nameFilterKey(filter.value))
const showFilter = computed(() => items.value.length > 1 || !!filter.value)
const matches = computed(() => needle.value
  ? items.value.filter(item => keyHas(nameFilterKey(item.name), needle.value))
  : items.value)
const activeItems = computed(() => matches.value.filter(item => !item.archived))
const archivedItems = computed(() => matches.value.filter(item => item.archived))

function openMatch(): void {
  if (needle.value && activeItems.value.length === 1 && !archivedItems.value.length) {
    void openItem(activeItems.value[0])
  }
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const brackets = useBracketSigns()
const cycleKeys = computed(() => {
  const keys = isMac ? '⌘⌥' : 'Ctrl+Alt+'
  return t('workspaces.cycleKeys', { next: keys + brackets.value.right, previous: keys + brackets.value.left })
})
const name = ref('')
const nameError = ref('')
const saving = ref(false)
const listError = ref('')
/** The workspace whose plan slides into place, because it was just saved. */
const justSaved = ref('')

function refresh(): void {
  items.value = store.list()
  labelOpenButton()
}

function labelOpenButton(): void {
  const button = document.getElementById(OPEN_BUTTON_ID)
  if (!button) return
  const active = items.value.find((item) => item.active)
  const label = active ? t('workspaces.savedOpen', { name: active.name }) : t('workspaces.saved')
  button.setAttribute('aria-label', label)
  button.setAttribute('title', label)
}

function savedLabel(item: NamedWorkspaceSummary): string {
  return t('workspaces.savedAt', { panes: planText(item.layout), date: formatters().dateTime(item.savedAt) })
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
    if (current) {
      name.value = ''
      filter.value = ''
    }
    listError.value = ''
    justSaved.value = result.workspace?.id ?? ''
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
  if (item.locked && item.changed) return goBack(item)
  closeDialog()
  await switchToNamedWorkspace(item.id, props.switchDeps)
}

async function goBack(item: NamedWorkspaceSummary): Promise<void> {
  closeDialog()
  await backToSavedLayout(item.id, props.switchDeps)
}

async function setLocked(item: NamedWorkspaceSummary): Promise<void> {
  listError.value = failed(await store.setLocked(item.id, !item.locked))
}

async function updateItem(item: NamedWorkspaceSummary): Promise<void> {
  const confirmed = await window.prksConfirmDialog?.({
    title: t('workspaces.updateConfirmTitle'),
    message: t('workspaces.updateConfirm', { name: item.name }),
    confirmLabel: t('workspaces.updateConfirmLabel'),
    danger: false,
  })
  if (!confirmed) return
  const result = await store.updateWithCurrent(item.id)
  listError.value = failed(result)
  if (result.ok) justSaved.value = item.id
}

async function renameItem(item: NamedWorkspaceSummary): Promise<void> {
  const next = await window.prksPromptTextDialog?.({ title: t('workspaces.renameTitle'), defaultValue: item.name, okLabel: t('common.action.rename') })
  if (next == null || next === item.name) return
  listError.value = failed(await store.rename(item.id, next), next)
}

async function duplicateItem(item: NamedWorkspaceSummary): Promise<void> {
  const suggested = duplicateName(
    item.name,
    items.value.map((other) => other.name),
  )
  const next = await window.prksPromptTextDialog?.({ title: t('workspaces.duplicateTitle'), defaultValue: suggested, okLabel: t('common.action.duplicate') })
  if (next == null) return
  listError.value = failed(await store.duplicate(item.id, next), next)
}

async function setArchived(item: NamedWorkspaceSummary, archived: boolean): Promise<void> {
  const at = activeIndex(item)
  listError.value = failed(await store.setArchived(item.id, archived))
  // The row and its focused button moved to the other list.
  await nextTick()
  focusAfterListChange(at)
}

async function deleteItem(item: NamedWorkspaceSummary): Promise<void> {
  const confirmed = await window.prksConfirmDestructive?.({
    title: t('workspaces.deleteTitle'),
    message: t('workspaces.deleteConfirm', { name: item.name }),
    confirmLabel: t('workspaces.deleteConfirmLabel'),
  })
  if (!confirmed) return
  const at = activeIndex(item)
  listError.value = failed(await store.remove(item.id))
  // The row and its focused button are gone.
  await nextTick()
  focusAfterListChange(at)
}

function activeIndex(item: NamedWorkspaceSummary): number {
  return activeItems.value.findIndex((other) => other.id === item.id)
}

/**
 * On a touch screen the name field would summon the keyboard over the list,
 * so focus goes to the open row that took the changed row's place (`at`), or
 * to the archived list after a change there.
 */
function focusAfterListChange(at = 0): void {
  if (window.matchMedia?.('(pointer: coarse)').matches) {
    const rows = [...(pane.value?.querySelectorAll<HTMLElement>('button.prks-workspaces__open') ?? [])]
    const archived = pane.value?.querySelector<HTMLElement>('.prks-workspaces__archived summary') ?? undefined
    const target = (at < 0 ? archived : rows[Math.min(at, rows.length - 1)]) ?? rows[0] ?? archived
    if (target) {
      target.focus({ preventScroll: true })
      target.scrollIntoView?.({ block: 'nearest', behavior: 'instant' })
      return
    }
  }
  focusField(filter.value ? FILTER_ID : NAME_ID)
}

// A list change can remove the focused control (a filtered-out row, the filter itself).
let held: HTMLElement | null = null

function onFocusIn(event: FocusEvent): void {
  held = event.target instanceof HTMLElement ? event.target : null
}

function onFocusOut(event: FocusEvent): void {
  if (event.relatedTarget instanceof Node && !pane.value?.contains(event.relatedTarget)) held = null
}

onUpdated(() => {
  if (!held || held.isConnected) return
  held = null
  if (!document.activeElement || document.activeElement === document.body) focusAfterListChange()
})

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
  dismissInnerLayer: () => {
    if (!filter.value) return false
    filter.value = ''
    focusField(FILTER_ID)
    return true
  },
  closed: () => {
    held = null
  },
  opened: () => {
    filter.value = ''
    name.value = ''
    nameError.value = ''
    listError.value = ''
    justSaved.value = ''
    refresh()
  },
  focusInitial: () => {
    const body = document.getElementById(MODAL_ID)?.querySelector('.modal-body')
    if (body) body.scrollTop = 0
    focusAfterListChange()
  },
})
</script>

<template>
  <div ref="pane" class="form-pane prks-workspaces" @focusin="onFocusIn" @focusout="onFocusOut">
    <div class="prks-workspaces__save">
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :label="t('workspaces.saveAs')"
        :for-id="NAME_ID"
        :error="nameError || null"
      >
        <input
          :id="NAME_ID"
          v-model="name"
          type="text"
          maxlength="80"
          autocomplete="off"
          :placeholder="t('workspaces.namePlaceholder')"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
          @keydown="onNameKeydown"
        />
      </PrksField>
      <PrksButton id="prks-workspace-save" icon="save" variant="primary" :compact-label="t('workspaces.save')" :busy="saving" :busy-label="t('common.status.saving')" @click="saveNew" />
    </div>

    <h4 id="prks-workspaces-list-heading" :class="showFilter ? 'prks-sr-only' : 'prks-workspaces__heading'">
      {{ t('workspaces.saved') }}
    </h4>
    <PrksNameFilter
      v-if="showFilter"
      v-model="filter"
      :input-id="FILTER_ID"
      :label="t('workspaces.find')"
      :placeholder="t('workspaces.find')"
      @submit="openMatch"
    />
    <PrksInlineMessage v-if="listError" tone="error" status>{{ listError }}</PrksInlineMessage>
    <PrksState
      v-if="!matches.length || (!needle && !activeItems.length)"
      kind="empty"
      :message="needle ? t('common.noResults') : archivedItems.length ? t('workspaces.allArchived') : t('workspaces.none')"
    />
    <ul v-else-if="activeItems.length" class="prks-workspaces__list" aria-labelledby="prks-workspaces-list-heading">
      <li v-for="item in activeItems" :key="item.id" class="prks-workspaces__row" :data-workspace-id="item.id">
        <button
          type="button"
          class="prks-list-row prks-workspaces__open"
          :aria-label="t('workspaces.open', { name: item.name })"
          :aria-describedby="`prks-about-${item.id}`"
          :aria-current="item.active ? 'true' : undefined"
          @click="openItem(item)"
        >
          <WorkspacePlan :layout="item.layout" :enter="item.id === justSaved" />
          <span class="prks-workspaces__text">
            <span class="prks-workspaces__name">{{ item.name }}</span>
            <span :id="`prks-about-${item.id}`" class="prks-workspaces__meta">
              <span v-if="item.active" class="prks-workspaces__current">{{ t('workspaces.openNow') }}</span>{{ savedLabel(item) }}
              <span v-if="item.locked || item.active" class="prks-workspaces__state">{{ item.locked ? t('workspaces.lockedHint') : t('workspaces.autosaveHint') }}</span>
            </span>
          </span>
        </button>
        <div class="prks-workspaces__actions">
          <PrksButton
            v-if="item.changed"
            class="prks-workspaces__back"
            icon="undo-2"
            variant="secondary"
            size="sm"
            :aria-label="t('workspaces.backLabel', { name: item.name })"
            @click="goBack(item)"
          >{{ t('workspaces.back') }}</PrksButton>
          <PrksButton
            v-if="!item.active && !item.locked"
            icon="save"
            variant="ghost"
            :compact-label="t('common.action.update')"
            :aria-label="t('workspaces.updateLabel', { name: item.name })"
            :title="t('workspaces.updateTitle')"
            @click="updateItem(item)"
          />
          <PrksButton
            :icon="item.locked ? 'lock' : 'lock-open'"
            variant="ghost"
            :compact-label="item.locked ? t('workspaces.unlock') : t('workspaces.lock')"
            :aria-label="item.locked ? t('workspaces.unlockLabel', { name: item.name }) : t('workspaces.lockLabel', { name: item.name })"
            :title="item.locked ? t('workspaces.unlockTitle') : t('workspaces.lockTitle')"
            @click="setLocked(item)"
          />
          <PrksButton
            icon="pencil"
            variant="ghost"
            :compact-label="t('common.action.rename')"
            :aria-label="t('workspaces.renameLabel', { name: item.name })"
            @click="renameItem(item)"
          />
          <PrksButton
            icon="copy"
            variant="ghost"
            :compact-label="t('common.action.duplicate')"
            :aria-label="t('workspaces.duplicateLabel', { name: item.name })"
            @click="duplicateItem(item)"
          />
          <PrksButton
            icon="archive"
            variant="ghost"
            :compact-label="t('common.action.archive')"
            :aria-label="t('workspaces.archiveLabel', { name: item.name })"
            @click="setArchived(item, true)"
          />
          <PrksButton
            icon="trash"
            variant="quiet-danger"
            :compact-label="t('common.action.delete')"
            :aria-label="t('workspaces.deleteLabel', { name: item.name })"
            @click="deleteItem(item)"
          />
        </div>
      </li>
    </ul>
    <p v-if="!needle && activeItems.length > 1" class="prks-workspaces__hint">{{ t('workspaces.cycleHint', { keys: cycleKeys }) }}</p>

    <!-- Keyed by the search, so each new search opens Archived again after the user collapsed it. -->
    <details v-if="archivedItems.length" :key="needle" :open="!!needle" class="prks-workspaces__archived">
      <summary>{{ t('workspaces.archived', { count: archivedItems.length }) }}</summary>
      <ul class="prks-workspaces__list" :aria-label="t('workspaces.archivedList')">
        <li v-for="item in archivedItems" :key="item.id" class="prks-workspaces__row" :data-workspace-id="item.id">
          <div class="prks-workspaces__open prks-workspaces__open--static">
            <WorkspacePlan :layout="item.layout" />
            <span class="prks-workspaces__text">
              <span class="prks-workspaces__archived-name">{{ item.name }}</span>
              <span class="prks-workspaces__meta">{{ savedLabel(item) }}</span>
            </span>
          </div>
          <div class="prks-workspaces__actions">
            <PrksButton
              icon="archive-restore"
              variant="ghost"
              :compact-label="t('common.action.restore')"
              :aria-label="t('workspaces.restoreLabel', { name: item.name })"
              @click="setArchived(item, false)"
            />
            <PrksButton
              icon="trash"
              variant="quiet-danger"
              :compact-label="t('common.action.delete')"
              :aria-label="t('workspaces.deleteLabel', { name: item.name })"
              @click="deleteItem(item)"
            />
          </div>
        </li>
      </ul>
    </details>
  </div>
</template>

