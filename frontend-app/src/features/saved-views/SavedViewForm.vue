<script setup lang="ts">
/**
 * The Save View / Edit Saved View dialog body (#1036).
 *
 * ModalHost renders it as the body of the `#saved-view-modal` ModalDialog,
 * whose heading reads the exposed `title`. The openers (`prksOpenSavedViewModal` and the Search
 * and current-view variants) are installed while this form is mounted.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { captureDialogBaseline, isDialogOpen, useDialogLifecycle } from '../../modal/dialogs'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksField from '../../components/PrksField.vue'
import PrksKindSelects from '../../components/PrksKindSelects.vue'
import { t } from '../../i18n'
import type { SavedViewMode } from '../../api/saved-views'
import { newRequestId } from '../../api/request-id'
import { focusField } from '../create-forms/keyboard'
import { chosenKind, withKind } from '../search/bangs'
import {
  draftFromInput,
  openingFromSearchHash,
  openingFromView,
  SAVED_VIEW_NAME_REQUIRED,
  SAVED_VIEW_OFFLINE_MESSAGE,
  saveSavedView,
  stateFromOpening,
  type SavedViewCreateAttempt,
  type SavedViewDialogState,
  type SavedViewDraft,
  type SavedViewOpening,
} from './editor'
import { savedViewRecords } from './records'

const MODAL_ID = 'saved-view-modal'
const MODES = ['all', 'advanced', 'tag'] as const
const modeIcons = { all: 'layers', advanced: 'sliders-horizontal', tag: 'tag' }
const modeLabels = {
  all: 'savedViews.form.modeAll',
  advanced: 'savedViews.form.modeAdvanced',
  tag: 'savedViews.form.modeTag',
} as const

function modeLabel(mode: SavedViewMode): string {
  return t(modeLabels[mode])
}

const viewId = ref('')
const baseRevision = ref<number | null>(null)
const draft = reactive<SavedViewDraft>(stateFromOpening(null).draft)
const nameError = ref('')
const saveError = ref('')
const saving = ref(false)
/** Each opening's number. A Save that outlives its opening changes nothing. */
let opening = 0
/**
 * A create PRKS did not answer. The fields stay fixed: Save resends it with
 * its key. It outlives the opening that sent it until PRKS settles it, and
 * until then every create opening shows it again.
 */
const unconfirmed = shallowRef<SavedViewCreateAttempt | null>(null)
/** The create on the wire. */
let sending: SavedViewCreateAttempt | null = null
/** The close of a left create, while it runs. */
let closing: { attempt: SavedViewCreateAttempt; done: Promise<void> } | null = null
/** An opening waits for that close before it shows its own fields. */
const checking = ref(false)
/** A left create that PRKS committed, reported at the next opening. */
let earlierCreated = ''
const notice = ref('')

const editing = computed(() => !!viewId.value)
/** A create keeps its fields fixed from its send until it is answered, so a resend shows what it sends. */
const createFixed = computed(() => !editing.value && (saving.value || checking.value || unconfirmed.value !== null))
const title = computed(() => (editing.value ? t('savedViews.form.editTitle') : t('savedViews.form.createTitle')))
const helper = computed(() => (editing.value ? t('savedViews.form.editHelper') : t('savedViews.form.createHelper')))
const saveLabel = computed(() => (editing.value ? t('savedViews.form.saveChanges') : t('savedViews.form.save')))
const queryLabel = computed(() => (draft.mode === 'all' ? t('savedViews.form.allFields') : t('savedViews.form.keywords')))

const kindOf = (kind: 'format' | 'type') => computed({
  get: () => chosenKind(draft.q, kind),
  set: (value) => { draft.q = withKind(draft.q, kind, value) },
})
const format = kindOf('format')
const docType = kindOf('type')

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
 * Close the key of a create the dialog left unanswered. The first outcome
 * PRKS records decides: the close stops a late request from committing, or
 * answers the view it already made. Until PRKS answers, the create stays held.
 */
function settleLeftCreate(attempt: SavedViewCreateAttempt): Promise<void> {
  if (closing?.attempt === attempt) return closing.done
  const done = recordOwner().closeCreate(attempt.key).then(
    (view) => {
      if (unconfirmed.value !== attempt) return
      unconfirmed.value = null
      if (view) earlierCreated = attempt.input.name
    },
    () => undefined,
  ).finally(() => {
    if (closing?.attempt === attempt) closing = null
  })
  closing = { attempt, done }
  return done
}

/** Dismissal and replacement both leave a create this way: its answer no longer reaches the dialog. */
function abandonCreate(): void {
  const attempt = sending ?? unconfirmed.value
  if (!attempt) return
  opening += 1
  saving.value = false
  sending = null
  unconfirmed.value = attempt
  void settleLeftCreate(attempt)
}

/** `closeModals` also reaches a dialog that is only covered: it keeps its create. */
function dialogClosed(): void {
  if (!modalShown()) abandonCreate()
}

function show(state: SavedViewDialogState): void {
  viewId.value = state.viewId
  baseRevision.value = state.baseRevision
  Object.assign(draft, state.draft)
  nameError.value = ''
  saveError.value = ''
  notice.value = earlierCreated ? t('savedViews.form.earlierCreated', { name: earlierCreated }) : ''
  earlierCreated = ''
}

function openWith(next?: SavedViewOpening): void {
  if (window.prksOfflineGuardMutation?.(SAVED_VIEW_OFFLINE_MESSAGE()) === true) return
  abandonCreate()
  const state = stateFromOpening(next)
  const mine = ++opening
  saving.value = false
  checking.value = false
  const held = state.viewId ? null : unconfirmed.value
  if (!held) {
    show(state)
  } else {
    show({ viewId: '', baseRevision: null, draft: draftFromInput(held.input) })
    checking.value = true
    notice.value = t('savedViews.form.checkingEarlier', { name: held.input.name })
    void settleLeftCreate(held).then(async () => {
      if (mine !== opening) return
      checking.value = false
      if (unconfirmed.value !== held) {
        show(state)
        await nextTick()
        if (mine === opening && isDialogOpen(MODAL_ID)) captureDialogBaseline(MODAL_ID)
        return
      }
      notice.value = ''
      saveError.value = t('savedViews.error.earlierUnconfirmed')
    })
  }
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
  if (saving.value || checking.value) return
  const mine = opening
  const creating = !viewId.value
  const still = () => mine === opening && modalShown()
  saveError.value = ''
  if (!draft.name.trim()) {
    nameError.value = SAVED_VIEW_NAME_REQUIRED()
    focusField('saved-view-name')
    return
  }
  nameError.value = ''
  notice.value = ''
  saving.value = true
  const records = recordOwner()
  const outcome = await saveSavedView(
    { viewId: viewId.value, baseRevision: baseRevision.value, draft: { ...draft }, unconfirmed: unconfirmed.value },
    {
      create: (input, key) => {
        sending = { key, input }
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
  if (creating) unconfirmed.value = outcome.status === 'unconfirmed' ? outcome.attempt : null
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

function onFieldKeydown(event: KeyboardEvent): void {
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'text') return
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

// The unsaved-changes baseline waits until the fields show this opening's draft.
useDialogLifecycle({ opened: () => nextTick(), focusInitial, closed: dialogClosed })

defineExpose({ title })
</script>

<template>
  <div class="form-pane saved-view-modal__form" @keydown="onFieldKeydown">
    <p id="saved-view-modal-helper" class="modal-helper">{{ helper }}</p>
    <p
      id="saved-view-modal-error"
      class="folder-field-error"
      :class="{ hidden: !saveError }"
      role="alert"
    >{{ saveError }}</p>
    <p
      id="saved-view-modal-status"
      class="modal-helper"
      :class="{ hidden: !notice }"
      role="status"
    >{{ notice }}</p>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('savedViews.form.name')"
      required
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
      >
    </PrksField>
    <PrksChoiceGroup
      id="saved-view-mode"
      v-model="draft.mode"
      :choices="MODES"
      :label="t('savedViews.form.mode')"
      :label-for="modeLabel"
      :icons="modeIcons"
      :disabled="createFixed"
    />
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
      <PrksKindSelects v-model:format="format" v-model:type="docType" class="saved-view-kinds" :disabled="createFixed" />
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
    <div v-show="draft.mode !== 'all'" id="saved-view-field-paper-wrap">
      <label class="saved-view-paper">
        <input id="saved-view-paper" v-model="draft.onPaper" type="checkbox" :disabled="createFixed">
        {{ t('search.onPaper') }}
      </label>
      <PrksField v-if="draft.onPaper" v-slot="{ labelledBy, describedBy }" :label="t('search.place')" for-id="saved-view-place">
        <input
          id="saved-view-place"
          v-model="draft.place"
          :readonly="createFixed"
          type="text"
          maxlength="200"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
    </div>
  </div>
  <Teleport defer to="#saved-view-modal-footer">
    <PrksButton
      id="save-saved-view-btn"
      icon="bookmark"
      variant="primary"
      :busy="saving || checking"
      :busy-label="t('common.status.saving')"
      @click="onSave"
    >{{ saveLabel }}</PrksButton>
  </Teleport>
</template>
