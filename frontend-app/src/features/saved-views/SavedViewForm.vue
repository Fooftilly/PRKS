<script setup lang="ts">
/**
 * The Save View / Edit Saved View dialog body (#1036).
 *
 * ModalHost renders it as the body of the `#saved-view-modal` ModalDialog,
 * whose heading reads the exposed `title`. The openers (`prksOpenSavedViewModal` and the Search
 * and current-view variants) are installed while this form is mounted.
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import PrksField from '../../components/PrksField.vue'
import { t } from '../../i18n'
import type { SavedViewMode } from '../../api/saved-views'
import { newRequestId } from '../../api/request-id'
import { focusField } from '../create-forms/keyboard'
import {
  openingFromSearchHash,
  openingFromView,
  SAVED_VIEW_NAME_REQUIRED,
  SAVED_VIEW_OFFLINE_MESSAGE,
  saveSavedView,
  stateFromOpening,
  type SavedViewCreateAttempt,
  type SavedViewDraft,
  type SavedViewOpening,
} from './editor'
import { savedViewRecords } from './records'

const MODAL_ID = 'saved-view-modal'
const MODES: ReadonlyArray<{ value: SavedViewMode; label: () => string }> = [
  { value: 'all', label: () => t('savedViews.form.modeAll') },
  { value: 'advanced', label: () => t('savedViews.form.modeAdvanced') },
  { value: 'tag', label: () => t('savedViews.form.modeTag') },
]

const viewId = ref('')
const baseRevision = ref<number | null>(null)
const draft = reactive<SavedViewDraft>(stateFromOpening(null).draft)
const nameError = ref('')
const saveError = ref('')
const saving = ref(false)
/** Each opening's number. A Save that outlives its opening changes nothing. */
let opening = 0
/** A create PRKS did not answer. The fields stay fixed: Save resends it with its key. */
const unconfirmed = ref<SavedViewCreateAttempt | null>(null)
/** The key of the create on the wire. */
let sending: string | null = null

const editing = computed(() => !!viewId.value)
/** A create keeps its fields fixed from its send until it is answered, so a resend shows what it sends. */
const createFixed = computed(() => !editing.value && (saving.value || unconfirmed.value !== null))
const title = computed(() => (editing.value ? t('savedViews.form.editTitle') : t('savedViews.form.createTitle')))
const helper = computed(() => (editing.value ? t('savedViews.form.editHelper') : t('savedViews.form.createHelper')))
const saveLabel = computed(() => (editing.value ? t('savedViews.form.saveChanges') : t('savedViews.form.save')))
const queryLabel = computed(() => (draft.mode === 'all' ? t('savedViews.form.allFields') : t('savedViews.form.keywords')))

interface MainTabContext {
  getEntity?: (type: string) => unknown
}

interface SavedViewWindow {
  prksGetMainTabContext?: () => MainTabContext | null
}

function modalShown(): boolean {
  const el = document.getElementById(MODAL_ID)
  return el instanceof HTMLElement && !el.classList.contains('hidden')
}

function recordOwner() {
  return window.prksSavedViewRecords ?? savedViewRecords()
}

/**
 * The dialog is left with a create it never saw answered. Closing its key
 * stops a late request from committing, and tells every Saved View reader
 * about a create that already did.
 */
function abandonCreate(): void {
  const keys = [unconfirmed.value?.key, sending].filter((key): key is string => !!key)
  unconfirmed.value = null
  sending = null
  for (const key of new Set(keys)) void recordOwner().closeCreate(key).catch(() => undefined)
}

function openWith(next?: SavedViewOpening): void {
  if (window.prksOfflineGuardMutation?.(SAVED_VIEW_OFFLINE_MESSAGE()) === true) return
  abandonCreate()
  const state = stateFromOpening(next)
  opening += 1
  viewId.value = state.viewId
  baseRevision.value = state.baseRevision
  Object.assign(draft, state.draft)
  nameError.value = ''
  saveError.value = ''
  saving.value = false
  window.openModal?.(MODAL_ID, next?.returnFocus ? { returnFocus: next.returnFocus } : undefined)
}

/** The Search surface passes its owner's hash; the command palette uses the URL. */
function openFromSearch(searchHash?: string): void {
  const hash = typeof searchHash === 'string' && searchHash ? searchHash : window.location.hash
  const result = openingFromSearchHash(hash)
  if (!result.ok) {
    void window.prksAlertDialog?.({ title: t('savedViews.form.cannotSave'), message: result.message })
    return
  }
  openWith(result.opening)
}

/** Saved View detail is Main-only, so its record is the Main TabContext's entity. */
function openForCurrentView(): void {
  const ctx = (window as unknown as SavedViewWindow).prksGetMainTabContext?.() ?? null
  const view = ctx && typeof ctx.getEntity === 'function' ? ctx.getEntity('savedView') : null
  const next = openingFromView(view as Parameters<typeof openingFromView>[0])
  if (next) openWith(next)
}

function closeDialog(): void {
  if (typeof window.requestModalClose === 'function') window.requestModalClose('save')
  else (window as unknown as { closeModals?: () => void }).closeModals?.()
}

async function onSave(): Promise<void> {
  if (saving.value) return
  const mine = opening
  const still = () => mine === opening && modalShown()
  saveError.value = ''
  if (!draft.name.trim()) {
    nameError.value = SAVED_VIEW_NAME_REQUIRED()
    focusField('saved-view-name')
    return
  }
  nameError.value = ''
  saving.value = true
  const records = recordOwner()
  const outcome = await saveSavedView(
    { viewId: viewId.value, baseRevision: baseRevision.value, draft: { ...draft }, unconfirmed: unconfirmed.value },
    {
      create: (input, key) => {
        sending = key
        return records.create(input, key)
      },
      closeCreate: (key) => records.closeCreate(key),
      newKey: newRequestId,
      update: (id, input, base) => records.update(id, input, base),
      read: (id) => records.get(id),
      actionMessage: (err, fallback) => records.actionMessage(err, fallback),
    },
  )
  if (mine !== opening) return
  saving.value = false
  sending = null
  unconfirmed.value = outcome.status === 'unconfirmed' ? outcome.attempt : null
  if (!still()) return
  if (outcome.status === 'failed' || outcome.status === 'unconfirmed') {
    saveError.value = outcome.message
    return
  }
  if (outcome.status === 'conflict') {
    baseRevision.value = outcome.baseRevision
    saveError.value = outcome.message
    return
  }
  if (outcome.status === 'name-required') {
    nameError.value = SAVED_VIEW_NAME_REQUIRED()
    return
  }
  closeDialog()
  if (outcome.status === 'created' && outcome.id) {
    window.prksNavigate?.(`#/views/${encodeURIComponent(outcome.id)}`)
  } else {
    window.prksNavigate?.(window.location.hash, { replace: true })
  }
}

function onNameKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.isComposing || event.defaultPrevented) return
  event.preventDefault()
  // A held key is one decision: its repeats must not save again once a
  // conflict refreshed the revision -- that needs a second press.
  if (event.repeat) return
  void onSave()
}

function focusInitial(): void {
  focusField('saved-view-name')
}

onMounted(() => {
  window.prksOpenSavedViewModal = openWith
  window.prksOpenSavedViewModalFromCurrentSearch = openFromSearch
  window.prksOpenSavedViewModalForCurrentView = openForCurrentView
})

onBeforeUnmount(() => {
  if (window.prksOpenSavedViewModal === openWith) delete window.prksOpenSavedViewModal
  if (window.prksOpenSavedViewModalFromCurrentSearch === openFromSearch) {
    delete window.prksOpenSavedViewModalFromCurrentSearch
  }
  if (window.prksOpenSavedViewModalForCurrentView === openForCurrentView) {
    delete window.prksOpenSavedViewModalForCurrentView
  }
})

useDialogLifecycle({ focusInitial, closed: abandonCreate })

defineExpose({ title })
</script>

<template>
  <div class="form-pane">
    <p id="saved-view-modal-helper" class="modal-helper">{{ helper }}</p>
    <p
      id="saved-view-modal-error"
      class="folder-field-error"
      :class="{ hidden: !saveError }"
      role="alert"
    >{{ saveError }}</p>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('savedViews.form.name')"
      for-id="saved-view-name"
      :error="nameError || null"
    >
      <input
        id="saved-view-name"
        v-model="draft.name"
        :readonly="createFixed"
        type="text"
        :placeholder="t('savedViews.form.namePlaceholder')"
        maxlength="80"
        autocomplete="off"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="nameError ? 'true' : undefined"
        @keydown="onNameKeydown"
      >
    </PrksField>
    <fieldset class="saved-view-modal__mode">
      <legend>{{ t('savedViews.form.mode') }}</legend>
      <label v-for="option in MODES" :key="option.value" class="saved-view-modal__mode-opt">
        <input v-model="draft.mode" type="radio" name="saved-view-mode" :value="option.value" :disabled="createFixed">
        {{ option.label() }}
      </label>
    </fieldset>
    <div v-show="draft.mode !== 'tag'" id="saved-view-field-q-wrap">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="queryLabel" for-id="saved-view-q">
        <input
          id="saved-view-q"
          v-model="draft.q"
          :readonly="createFixed"
          type="text"
          maxlength="500"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
    </div>
    <div v-show="draft.mode === 'tag'" id="saved-view-field-tag-wrap">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('savedViews.form.tag')" for-id="saved-view-tag">
        <input
          id="saved-view-tag"
          v-model="draft.tag"
          :readonly="createFixed"
          type="text"
          maxlength="200"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
    </div>
    <div v-show="draft.mode !== 'all'" id="saved-view-field-author-wrap">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('savedViews.form.author')" for-id="saved-view-author">
        <input
          id="saved-view-author"
          v-model="draft.author"
          :readonly="createFixed"
          type="text"
          maxlength="200"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
    </div>
    <div v-show="draft.mode !== 'all'" id="saved-view-field-publisher-wrap">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('savedViews.form.publisher')" for-id="saved-view-publisher">
        <input
          id="saved-view-publisher"
          v-model="draft.publisher"
          :readonly="createFixed"
          type="text"
          maxlength="200"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
    </div>
    <PrksButton
      id="save-saved-view-btn"
      variant="primary"
      :busy="saving"
      :busy-label="t('common.status.saving')"
      @click="onSave"
    >{{ saveLabel }}</PrksButton>
  </div>
</template>
