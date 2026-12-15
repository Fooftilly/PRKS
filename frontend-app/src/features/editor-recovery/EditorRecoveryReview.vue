<script setup lang="ts">
/**
 * Review of unsaved recovery drafts for one editor (#466 slice 3).
 *
 * Every draft can be inspected and copied. The actions offered are the ones
 * the adapter judged safe for that draft now: Restore for editing when it
 * overwrites nothing, Compare when the current note must be weighed first,
 * and Discard (after confirmation). Compare shows the current note beside an
 * editable copy of the recovered text; only "Replace note with this text"
 * writes, and only through the editor's ordinary save path. Close changes
 * nothing; once the text to keep was edited, Close, Back, Escape and the
 * backdrop confirm before that text is dropped. A refused action (the draft or note changed meanwhile) reloads
 * the list instead of acting on what it showed.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import {
  completenessText,
  currentNoteText,
  failureText,
  lengthText,
  originText,
  pipelineText,
  queueText,
  reasonText,
  typedAtText,
  type RecoveryEntity,
  type RecoverySubject,
} from './labels'
import type { RecoveryActionResult, RecoveryCandidateView, RecoveryDetails, ReviewActions } from './types'


const props = defineProps<{
  subject: RecoverySubject
  /** The Work's or Folder's title, for identity. */
  entityTitle: string
  /** What the editor belongs to; 'work' when absent. */
  entity?: RecoveryEntity
  actions: ReviewActions
  /** Receives this dialog's close request, for Escape. */
  bindClose?: (request: () => void) => void
  /**
   * Receives this dialog's detach: the editor it was opened for is gone. It
   * returns true when the dialog stays open because it holds edited text.
   */
  bindDetach?: (detach: () => boolean) => void
}>()

const emit = defineEmits<{
  close: []
}>()

const COPY_FEEDBACK_MS = 1500

const dialog = ref<HTMLElement | null>(null)
const details = ref<RecoveryDetails | null>(null)
const loading = ref(true)
const unavailable = ref(false)
const selectedId = ref<string | null>(null)
const busy = ref<string | null>(null)
const message = ref('')
const comparing = ref(false)
const chosenText = ref('')
/** The recovered body Compare started from; edits beyond it are the user's only copy. */
const composedFrom = ref<string | null>(null)
/** Edited text whose comparison a refresh ended; kept so it can still be copied. */
const leftover = ref<string | null>(null)
let closing = false
const copyLabel = ref<Record<string, LiveText>>({})
let copyTimers: Array<ReturnType<typeof setTimeout>> = []
let disposed = false

const selected = computed<RecoveryCandidateView | null>(() => {
  const list = details.value ? details.value.candidates : []
  return list.find((c) => c.draftId === selectedId.value) || null
})
const headingId = 'editor-recovery-review-heading'

async function load(keepMessage = false): Promise<void> {
  loading.value = true
  if (!keepMessage) message.value = ''
  const next = await props.actions.load().catch(() => null)
  if (disposed) return
  loading.value = false
  const edited = comparing.value && chosenText.value !== composedFrom.value
  if (!next) {
    // Nothing left to compare against, but the edited text is still the user's.
    if (edited) leftover.value = chosenText.value
    comparing.value = false
    unavailable.value = true
    details.value = null
    return
  }
  unavailable.value = false
  details.value = next
  // A refused Replace keeps the combined text while its draft can still be compared.
  const still = next.candidates.find((c) => c.draftId === selectedId.value)
  const keep = !!still && still.action === 'reconcile' && still.body === composedFrom.value
  if (edited && !keep) leftover.value = chosenText.value
  comparing.value = comparing.value && keep
  // Never pick a winner: the first row is shown, nothing is applied.
  if (!next.candidates.some((c) => c.draftId === selectedId.value)) {
    selectedId.value = next.candidates.length ? next.candidates[0]!.draftId : null
  }
}

/** Resolves true when the action succeeded. */
async function run(name: string, act: () => Promise<RecoveryActionResult>, closeOnSuccess: boolean): Promise<boolean> {
  if (busy.value) return false
  busy.value = name
  message.value = ''
  let result: RecoveryActionResult
  try {
    result = await act()
  } catch {
    result = { ok: false, code: 'failed' }
  }
  if (disposed) return false
  busy.value = null
  if (result.ok) {
    if (closeOnSuccess) {
      emit('close')
      return true
    }
    await load()
    return true
  }
  message.value = failureText(result.code)
  await load(true)
  return false
}

async function restore(): Promise<void> {
  const d = details.value
  const c = selected.value
  if (!d || !c || busy.value) return
  // Restoring closes Review: edited text left from a comparison goes with it.
  if (!(await mayDropComposed().catch(() => false)) || disposed) return
  void run('restore', () => props.actions.restore(d, c), true)
}

async function startCompare(): Promise<void> {
  const c = selected.value
  if (!c || c.body === null || busy.value) return
  // A new comparison starts from the draft again: edited text left from the last one goes.
  if (!(await mayDropComposed().catch(() => false)) || disposed) return
  chosenText.value = c.body
  composedFrom.value = c.body
  leftover.value = null
  comparing.value = true
  message.value = ''
}

/** True when nothing composed would be lost, or the user chose to drop it. */
function composedEdited(): boolean {
  return (comparing.value && chosenText.value !== composedFrom.value) || leftover.value !== null
}

async function mayDropComposed(): Promise<boolean> {
  if (!composedEdited()) return true
  return props.actions.confirm({
    title: t('editorRecovery.review.dropTitle'),
    message: t('editorRecovery.review.dropBody'),
    confirmLabel: t('editorRecovery.review.dropConfirm'),
    cancelLabel: t('editorRecovery.review.dropCancel'),
    danger: true,
  })
}

async function back(): Promise<void> {
  if (busy.value || closing) return
  closing = true
  const ok = await mayDropComposed().catch(() => false)
  closing = false
  if (ok && !disposed) {
    comparing.value = false
    leftover.value = null
  }
}

async function replace(): Promise<void> {
  const d = details.value
  const c = selected.value
  if (!d || !c || busy.value) return
  const revision = d.current.revision
  const ok = await props.actions.confirm({
    title: props.subject === 'reminders' ? t('editorRecovery.review.replaceTitleReminders') : t('editorRecovery.review.replaceTitleResearchNotes'),
    message: revision === null ? t('editorRecovery.review.replaceBody') : t('editorRecovery.review.replaceBodyAt', { revision: String(revision) }),
    confirmLabel: t('editorRecovery.review.replaceConfirm'),
    danger: true,
  })
  if (!ok || disposed) return
  const shown = d.current
  const text = chosenText.value
  void run('replace', () => props.actions.replace(d, c, text, shown), true)
}

async function discard(): Promise<void> {
  const d = details.value
  const c = selected.value
  if (!d || !c || busy.value) return
  const withEdits = composedEdited()
  const length = lengthText(c.length)
  // Its owner could not be proven gone: say exactly what may be lost. Cancel stays the safe default.
  const message = c.lineage === 'unknown'
    ? (withEdits ? t('editorRecovery.review.discardUnknownEdited', { length }) : t('editorRecovery.review.discardUnknown', { length }))
    : (withEdits ? t('editorRecovery.review.discardKnownEdited', { length }) : t('editorRecovery.review.discardKnown', { length }))
  const ok = await props.actions.confirm({
    title: t('editorRecovery.review.discardTitle'),
    message,
    confirmLabel: t('editorRecovery.review.discard'),
    danger: true,
  })
  if (!ok || disposed) return
  // Confirmed: the edited text goes with the draft, and the refresh must not keep it.
  const edited = comparing.value && chosenText.value !== composedFrom.value ? chosenText.value : leftover.value
  comparing.value = false
  leftover.value = null
  const done = await run('discard', () => props.actions.discard(d, c), false)
  // Refused: nothing was discarded, so neither is the edited text.
  if (!done && !disposed && edited !== null) leftover.value = edited
}

async function copy(key: string, text: string | null): Promise<void> {
  if (text === null) return
  let label: LiveText = () => t('common.status.copied')
  try {
    await props.actions.copy(text)
  } catch {
    label = () => t('common.status.copyFailed')
  }
  if (disposed) return
  copyLabel.value = { ...copyLabel.value, [key]: label }
  copyTimers.push(
    setTimeout(() => {
      const next = { ...copyLabel.value }
      delete next[key]
      copyLabel.value = next
    }, COPY_FEEDBACK_MS),
  )
}

async function close(): Promise<void> {
  if (busy.value || closing) return
  closing = true
  const ok = await mayDropComposed().catch(() => false)
  closing = false
  if (ok && !disposed) emit('close')
}

/** Escape reaches Review through the page's modal lifecycle, under the same policy. */
props.bindClose?.(() => void close())

/**
 * The editor went away (route change, pane replaced). Nothing can act any
 * more, but edited text to keep is the user's only copy: it stays, to copy,
 * and closing still asks first.
 */
function detach(): boolean {
  if (!composedEdited()) return false
  if (comparing.value && chosenText.value !== composedFrom.value) leftover.value = chosenText.value
  comparing.value = false
  details.value = null
  loading.value = false
  unavailable.value = true
  return true
}
props.bindDetach?.(detach)

onMounted(() => {
  void load().then(() => nextTick(() => dialog.value?.focus()))
})

onBeforeUnmount(() => {
  disposed = true
  for (const timer of copyTimers) clearTimeout(timer)
  copyTimers = []
})
</script>

<template>
  <div class="modal-backdrop" data-prks-role="editor-recovery-review-backdrop" role="presentation" @click.self="close()">
    <div
      id="editor-recovery-review-modal"
      ref="dialog"
      class="modal editor-recovery-review"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="headingId"
      tabindex="-1"
      data-prks-role="editor-recovery-review"
    >
      <div class="modal-header">
        <h3 :id="headingId">{{ subject === 'reminders' ? t('editorRecovery.review.titleReminders') : t('editorRecovery.review.titleResearchNotes') }}</h3>
        <PrksIconButton class="close-btn" :label="t('common.action.close')" data-prks-role="editor-recovery-close" @click="close()">
          ×
        </PrksIconButton>
      </div>
      <div class="modal-body editor-recovery-review__body">
        <p class="modal-helper editor-recovery-review__identity">
          <strong data-prks-role="editor-recovery-entity">{{ entityTitle }}</strong>
          <template v-if="details">
            · <I18nText keypath="editorRecovery.review.currentNote"><template #state><span data-prks-role="editor-recovery-current">{{ currentNoteText(details.current) }}</span></template></I18nText>
            · <span data-prks-role="editor-recovery-queue">{{ queueText(details.current) }}</span>
          </template>
        </p>
        <PrksInlineMessage v-if="message" tone="error" status data-prks-role="editor-recovery-message">{{ message }}</PrksInlineMessage>
        <div v-if="leftover !== null" class="editor-recovery-review__leftover" data-prks-role="editor-recovery-leftover">
          <PrksInlineMessage tone="warning">{{ t('editorRecovery.review.leftover') }}</PrksInlineMessage>
          <PrksButton size="sm" data-prks-role="editor-recovery-copy-leftover" @click="copy('leftover', leftover)">{{ copyLabel.leftover?.() || t('editorRecovery.review.copyEdited') }}</PrksButton>
        </div>
        <PrksInlineMessage v-if="loading && !details">{{ t('common.status.loading') }}</PrksInlineMessage>
        <PrksInlineMessage v-else-if="unavailable" tone="error" status>
          {{ t('editorRecovery.review.unavailable') }}
        </PrksInlineMessage>
        <PrksInlineMessage v-else-if="details && !details.candidates.length" status data-prks-role="editor-recovery-empty">
          {{ t('editorRecovery.review.empty') }}
        </PrksInlineMessage>
        <div v-else-if="details" class="editor-recovery-review__layout">
          <fieldset class="editor-recovery-review__list" :disabled="!!busy || comparing">
            <legend class="editor-recovery-review__legend">{{ t('editorRecovery.review.drafts', { count: details.candidates.length }) }}</legend>
            <label
              v-for="c in details.candidates"
              :key="c.draftId"
              class="editor-recovery-review__item"
              :class="{ 'editor-recovery-review__item--selected': c.draftId === selectedId }"
              data-prks-role="editor-recovery-candidate"
              :data-draft-id="c.draftId"
            >
              <input v-model="selectedId" type="radio" name="editor-recovery-draft" :value="c.draftId">
              <span class="editor-recovery-review__item-text">
                <span class="editor-recovery-review__item-title">{{ typedAtText(c.updatedAt) }} · {{ lengthText(c.length) }}</span>
                <span class="editor-recovery-review__item-meta">{{ originText(c) }} · {{ completenessText(c) }}</span>
              </span>
            </label>
          </fieldset>
          <section v-if="selected" class="editor-recovery-review__detail" data-prks-role="editor-recovery-detail">
            <dl class="editor-recovery-review__facts">
              <dt>{{ t('editorRecovery.review.lastTyped') }}</dt>
              <dd>{{ typedAtText(selected.updatedAt) }}</dd>
              <dt>{{ t('editorRecovery.review.from') }}</dt>
              <dd data-prks-role="editor-recovery-origin">{{ originText(selected) }}</dd>
              <dt>{{ t('editorRecovery.review.completeness') }}</dt>
              <dd data-prks-role="editor-recovery-completeness">{{ completenessText(selected) }}</dd>
              <dt>{{ t('editorRecovery.review.length') }}</dt>
              <dd>{{ lengthText(selected.length) }}</dd>
              <dt>{{ t('editorRecovery.review.whenLeft') }}</dt>
              <dd>{{ selected.typedOnRevision === null ? pipelineText(selected.pipelineState) : t('editorRecovery.review.whenLeftAt', { state: pipelineText(selected.pipelineState), revision: String(selected.typedOnRevision) }) }}</dd>
              <dt>{{ t('editorRecovery.review.why') }}</dt>
              <dd data-prks-role="editor-recovery-reason">{{ reasonText(selected, entity) }}</dd>
            </dl>
            <div v-if="comparing && details" class="editor-recovery-review__compare" data-prks-role="editor-recovery-compare">
              <label class="editor-recovery-review__column">
                <span class="editor-recovery-review__column-label">{{ t('editorRecovery.review.currentNoteColumn') }}</span>
                <textarea class="prks-input editor-recovery-review__text" readonly :value="details.current.text" data-prks-role="editor-recovery-current-text"></textarea>
              </label>
              <label class="editor-recovery-review__column">
                <span class="editor-recovery-review__column-label">{{ t('editorRecovery.review.keepColumn') }}</span>
                <textarea v-model="chosenText" class="prks-input editor-recovery-review__text" data-prks-role="editor-recovery-chosen-text"></textarea>
              </label>
            </div>
            <label v-else-if="selected.body !== null" class="editor-recovery-review__column">
              <span class="editor-recovery-review__column-label">{{ t('editorRecovery.review.recoveredText') }}</span>
              <textarea class="prks-input editor-recovery-review__text" readonly :value="selected.body" data-prks-role="editor-recovery-text"></textarea>
            </label>
          </section>
        </div>
      </div>
      <div class="modal-footer editor-recovery-review__actions">
        <template v-if="selected && comparing">
          <PrksButton variant="ghost" :disabled="!!busy" data-prks-role="editor-recovery-back" @click="back">{{ t('common.action.back') }}</PrksButton>
          <PrksButton :disabled="!!busy" data-prks-role="editor-recovery-copy-current" @click="copy('current', details ? details.current.text : null)">{{ copyLabel.current?.() || t('editorRecovery.review.copyCurrent') }}</PrksButton>
          <div class="editor-recovery-review__destructive">
            <PrksButton variant="danger" :busy="busy === 'replace'" :busy-label="t('editorRecovery.review.replacing')" :disabled="!!busy" data-prks-role="editor-recovery-replace" @click="replace">{{ t('editorRecovery.review.replace') }}</PrksButton>
            <PrksButton variant="quiet-danger" :disabled="!!busy" data-prks-role="editor-recovery-discard" @click="discard">{{ t('editorRecovery.review.keepCurrent') }}</PrksButton>
          </div>
        </template>
        <template v-else-if="selected">
          <PrksButton v-if="selected.action === 'restore'" variant="primary" :busy="busy === 'restore'" :busy-label="t('editorRecovery.review.restoring')" :disabled="!!busy" data-prks-role="editor-recovery-restore" @click="restore">{{ t('editorRecovery.review.restore') }}</PrksButton>
          <PrksButton v-if="selected.action === 'reconcile'" variant="primary" :disabled="!!busy" data-prks-role="editor-recovery-compare-btn" @click="startCompare">{{ t('editorRecovery.review.compare') }}</PrksButton>
          <PrksButton :disabled="!!busy || selected.body === null" data-prks-role="editor-recovery-copy" @click="copy('draft', selected.body)">{{ copyLabel.draft?.() || t('editorRecovery.review.copyText') }}</PrksButton>
          <PrksButton
            class="editor-recovery-review__discard"
            v-if="selected.lineage !== 'self-live' && selected.lineage !== 'other-live'"
            variant="quiet-danger"
            :busy="busy === 'discard'"
            :busy-label="t('editorRecovery.review.discarding')"
            :disabled="!!busy"
            data-prks-role="editor-recovery-discard"
            @click="discard"
          >{{ t('editorRecovery.review.discard') }}</PrksButton>
        </template>
        <PrksButton variant="ghost" class="editor-recovery-review__close" :disabled="!!busy" data-prks-role="editor-recovery-cancel" @click="close()">{{ t('common.action.close') }}</PrksButton>
      </div>
    </div>
  </div>
</template>
