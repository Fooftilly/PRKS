<script setup lang="ts">
import { t } from '../../i18n'
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import ParentOptionLabel from './ParentOptionLabel.vue'
import { parentOptions, type ParentOption } from './parent-options'
import { sameSpelling } from '../name-filter'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { useComboboxPanel } from './combobox-panel'
import { fieldValue, setFieldValue } from './dom'
import { inCatalogue, useHeldChoice } from './held-choice'
import { createGroupSaveGate } from './group-save'
import { serverRuleRefusal } from './server-rules'
import { bindComboboxKeys, createSubmitKeyHandler, focusField, focusInvalidField, focusInitialField, markComboboxRendered } from './keyboard'
import {
  createGroupDurably,
  finishGroupCreate,
  groupCreateFailureMessage,
  resolveGroupParent,
} from './submit'

interface GroupRow {
  id?: string
  name?: string
  parent_id?: string | null
}

interface GroupWindow {
  prksEnsureAllGroupsCache?: () => Promise<GroupRow[] | null>
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
}

type ParentRow = (ParentOption<GroupRow> & { create?: false }) | { create: true; name: string; picked: boolean }

const loading = ref(false)
let catalogueEpoch = 0
const groupBusy = ref(false)
const parentRows = ref<ParentRow[]>([])
const parentId = ref('')
const parentPath = ref('')
const parentError = ref<string | null>(null)
const nameError = ref<string | null>(null)
const descriptionError = ref<string | null>(null)
/** Name chosen through the Create row; empty when an existing group or nothing is picked. */
let parentCreateName = ''
const { hidden: parentHidden, open: parentOpen, show: showParent, hide: hideParent, hideNow: hideParentNow } =
  useComboboxPanel()
const gate = createGroupSaveGate()

let groups: GroupRow[] = []

function runtime(): GroupWindow {
  return window as unknown as GroupWindow
}

interface ParentChoice { id: string; name: string; path: string; createName: string }

/** Shows `choice` in the Parent field. */
function setParent(choice: ParentChoice): void {
  setFieldValue('group-parent-id', choice.id)
  setFieldValue('group-parent-search', choice.name)
  parentPath.value = choice.path
  parentCreateName = choice.createName
  parentError.value = null
}

const heldParent = useHeldChoice('group-parent-search', {
  read: (): ParentChoice | null => {
    const id = fieldValue('group-parent-id').trim()
    if (!id && !parentCreateName) return null
    return { id, name: fieldValue('group-parent-search'), path: parentPath.value, createName: parentCreateName }
  },
  restore: setParent,
})

function renderParents(): void {
  const id = parentId.value = fieldValue('group-parent-id')
  const typed = inCatalogue(groups, id) || parentCreateName ? '' : fieldValue('group-parent-search').trim()
  const rows: ParentRow[] = parentOptions(groups, typed, group => String(group.name || ''), { pickedId: id })
  const exact = !!typed && !!rows[0] && sameSpelling(rows[0].name, typed)
  if (parentCreateName) rows.unshift({ name: parentCreateName, create: true, picked: true })
  else if (typed && !exact && !loading.value) rows.unshift({ name: typed, create: true, picked: false })
  parentRows.value = rows
  showParent()
  markComboboxRendered('group-parent-search', nextTick())
}

function isPicked(row: ParentRow): boolean {
  return row.create ? row.picked : !!parentId.value && row.item.id === parentId.value
}

function parentNotPicked(): boolean {
  const typed = fieldValue('group-parent-search').trim()
  if (!typed || fieldValue('group-parent-id').trim()) return false
  return parentCreateName !== typed
}

function bindParentKeys(): void {
  bindComboboxKeys('group-parent-search', 'group-parent-results', {
    onOpen: onParentFocus,
    onEscape: closeParentList,
    enterCreates: true,
  })
}

onMounted(bindParentKeys)
onBeforeUnmount(() => {
  catalogueEpoch += 1
  cancelBlurCollapse()
})

async function loadGroups(): Promise<void> {
  const epoch = ++catalogueEpoch
  loading.value = true
  try {
    const rows = await runtime().prksEnsureAllGroupsCache?.()
    if (epoch === catalogueEpoch && Array.isArray(rows)) groups = rows
  } catch {
    // Keep the last known groups available when a refresh fails.
  } finally {
    if (epoch === catalogueEpoch) {
      loading.value = false
      if (parentOpen.value && blurTimer == null) renderParents()
    }
  }
}

function prepare(): void {
  heldParent.drop()
  setFieldValue('group-parent-search', '')
  setFieldValue('group-parent-id', '')
  parentCreateName = ''
  parentError.value = null
  hideParentNow()
  // New opening: allow a fresh Create. An older in-flight save keeps its own
  // opening token and must not clear this busy flag when it settles.
  groupBusy.value = false
  groups = []
  void loadGroups()
}

function onParentFocus(): void {
  cancelBlurCollapse()
  bindParentKeys()
  heldParent.onFocus()
  if (!loading.value) void loadGroups()
  renderParents()
}

function clearParent(): void {
  cancelBlurCollapse()
  setFieldValue('group-parent-id', '')
  parentCreateName = ''
  heldParent.drop()
  setFieldValue('group-parent-search', '')
  focusField('group-parent-search')
  onParentInput()
}

function onParentInput(): void {
  parentPath.value = ''
  setFieldValue('group-parent-id', '')
  parentCreateName = ''
  parentError.value = null
  renderParents()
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
  parentError.value = parentCreateName ? serverRuleRefusal('CREATE_PERSON_GROUP', { name: parentCreateName.trim() }) : null
  heldParent.onBlur(() => {
    if (parentNotPicked()) parentError.value = t('createForms.group.parentNotPicked')
  })
}

function pickParent(row: ParentRow): void {
  setParent(row.create
    ? { id: '', name: row.name, path: '', createName: row.name }
    : { id: String(row.item.id || ''), name: row.name, path: row.path, createName: '' })
  heldParent.picked()
  hideParentNow()
}

function checkName(): void {
  const name = fieldValue('group-name').trim()
  nameError.value = name ? serverRuleRefusal('CREATE_PERSON_GROUP', { name }) : t('createForms.group.nameRequired')
}

function checkDescription(): void {
  descriptionError.value = serverRuleRefusal('CREATE_PERSON_GROUP', { description: fieldValue('group-description').trim() })
}

async function onSave(): Promise<void> {
  const name = fieldValue('group-name')
  checkName()
  checkDescription()
  if (nameError.value) {
    await focusInvalidField('group-name')
    return
  }
  if (parentNotPicked()) {
    parentError.value = t('createForms.group.parentNotPicked')
    await focusInvalidField('group-parent-search')
    return
  }
  if (parentCreateName) {
    parentError.value = serverRuleRefusal('CREATE_PERSON_GROUP', { name: parentCreateName.trim() })
    if (parentError.value) {
      await focusInvalidField('group-parent-search')
      return
    }
  }
  if (descriptionError.value) {
    await focusInvalidField('group-description')
    return
  }
  const w = runtime()
  await gate.save({
    modal: () => {
      const el = document.getElementById('group-modal')
      return el instanceof HTMLElement ? el : null
    },
    isBusy: () => groupBusy.value,
    setBusy: (busy) => {
      groupBusy.value = busy
    },
    readDraft: () => ({
      name,
      parentId: fieldValue('group-parent-id').trim(),
      parentQuery: fieldValue('group-parent-search').trim(),
      description: fieldValue('group-description'),
    }),
    resolveParent: resolveGroupParent,
    createGroup: createGroupDurably,
    alert: async (message, title) => {
      await w.prksAlertMessage?.(message, title)
    },
    failureMessage: groupCreateFailureMessage,
    afterCreate: finishGroupCreate,
  })
}

const onKeydown = createSubmitKeyHandler(['group-name'], () => void onSave())

function focusInitial(): void {
  focusInitialField('group-name')
}

/** A closed dialog drops its draft, so the next New Group starts blank (#373). */
function resetFields(): void {
  parentPath.value = ''
  catalogueEpoch += 1
  cancelBlurCollapse()
  heldParent.drop()
  setFieldValue('group-name', '')
  setFieldValue('group-description', '')
  setFieldValue('group-parent-search', '')
  setFieldValue('group-parent-id', '')
  parentCreateName = ''
  parentError.value = null
  nameError.value = null
  descriptionError.value = null
  hideParentNow()
}

/** Escape's inner layer: closes an open parent list. True when one was open. */
function closeParentList(): boolean {
  if (!parentOpen.value) return false
  cancelBlurCollapse()
  heldParent.putBack()
  hideParentNow()
  return true
}

// The groups catalogue loads in the background: the dialog is usable at once,
// and the parent list fills when it arrives.
useDialogLifecycle({
  opened: prepare,
  focusInitial,
  closed: resetFields,
  dismissInnerLayer: closeParentList,
})
</script>

<template>
  <div class="form-pane" @keydown="onKeydown">
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.group.name')" required for-id="group-name" :error="nameError">
      <input
        id="group-name"
        type="text"
        :placeholder="t('createForms.group.namePlaceholder')"
        autocomplete="off"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="nameError ? 'true' : undefined"
        @input="checkName"
      >
    </PrksField>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('createForms.group.parent')"
      for-id="group-parent-search"
      :help="t('createForms.group.parentHelp')"
      :also-described-by="parentPath ? 'group-parent-place' : undefined"
      :error="parentError"
    >
      <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
        <div class="tag-add-shell__field">
          <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
          <input
            id="group-parent-search"
            class="tag-add-shell__input"
            type="text"
            :placeholder="t('createForms.group.parentPlaceholder')"
            autocomplete="off"
            :aria-label="t('createForms.group.parentSearch')"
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
            :compact-label="t('createForms.group.clearParent')"
            @mousedown.prevent
            @click="clearParent"
          />
        </div>
        <input id="group-parent-id" type="hidden">
        <div
          id="group-parent-results"
          class="combobox-results combobox-results--tag-panel"
          :class="{ hidden: parentHidden, 'is-open': parentOpen }"
        >
          <div v-if="parentRows.length === 0" class="result-item no-results">{{ loading ? t('common.status.loading') : t('createForms.group.noResults') }}</div>
          <div
            v-for="row in parentRows"
            :key="row.create ? `create:${row.name}` : row.item.id"
            class="result-item"
            :class="{ 'result-item--create': row.create && !row.picked }"
            :aria-current="isPicked(row) ? 'true' : undefined"
            @mousedown.left.prevent="pickParent(row)"
          >
            <span v-if="row.create" class="prks-parent-option">
              <PrksIcon name="plus" size="nav" />
              <span>{{ t('createForms.group.createRow', { name: row.name }) }}</span>
            </span>
            <ParentOptionLabel v-else :name="row.name" :path="row.path" icon="users" />
            <PrksIcon v-if="isPicked(row)" class="prks-current-option" name="check" size="nav" />
          </div>
        </div>
      </div>
      <p v-if="parentPath" id="group-parent-place" class="prks-field__help">{{ t('createForms.parent.place', { path: parentPath }) }}</p>
    </PrksField>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('common.field.description')"
      for-id="group-description"
      :error="descriptionError"
    >
      <textarea
        id="group-description"
        :placeholder="t('common.field.optional')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="descriptionError ? 'true' : undefined"
        @input="checkDescription"
      ></textarea>
    </PrksField>
  </div>
  <Teleport defer to="#group-modal-footer">
    <PrksButton
      id="save-group-btn"
      variant="primary"
      :busy="groupBusy"
      :busy-label="t('createForms.group.creating')"
      @click="onSave"
    >{{ t('createForms.group.save') }}</PrksButton>
  </Teleport>
</template>
