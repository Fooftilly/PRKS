<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowReactive, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { bindFloatingPosition } from '../../floating/bind-floating-position'
import { readOnly } from '../library-role/role'
import HighlightChip from './HighlightChip.vue'
import { highlightMeanings, meaningById, type NamedMeaning } from './highlight-meanings'
import type { WorkPdfHighlight } from './pdf-adapter'
import { popupDraftForSession, type PopupDraftIdentity } from './pdf-annotation-popup-draft'
import {
  annotationPopupEscapeYields,
  focusAfterAnnotationPopupClose,
  focusStaysOnFocusedTile,
  rememberAnnotationPopupOpener,
} from './pdf-annotation-popup-focus'

export interface AnnotationPopupView {
  open: boolean
  annId: string
  epoch: number
  comment: string
  meta: string
  pageIndex: number | null
  generation: number | null
  deletable: boolean
  quotable: boolean
  highlight?: WorkPdfHighlight | null
}

const props = defineProps<{
  state: AnnotationPopupView
  tabId: string
  anchor: () => HTMLElement | null
  boundary: () => HTMLElement | null
  /** The place of the box among the comments beside the pages; null keeps it over the page. */
  dock?: () => HTMLElement | null
  onDraft?: (text: string) => void
  onSave: (text: string, ticket: { generation: number; annId: string; epoch: number }) => void
  onClose: (ticket: { generation: number; annId: string; epoch: number }) => void
  onMeaning?: (meaning: NamedMeaning | null, ticket: { generation: number; annId: string; epoch: number }) => void
  onDelete: (ticket: { generation: number; annId: string; epoch: number }) => void
  /**
   * Saves the text the annotation marks as a Passage. Absent when the host
   * cannot save Passages. The action stays busy until a returned promise settles;
   * a notice that it answers takes the place of the action.
   */
  onPassage?: (ticket: { generation: number; annId: string; epoch: number }) => unknown
}>()

const commentId = computed(() => `prks-pdf-comment-${props.tabId}`)
const meaning = computed(() => meaningById(props.state.highlight?.meaning ?? ''))
/** What the radio buttons show: the reader's choice until the viewer answers. */
const picked = ref('')
watch([() => props.state.highlight, meaning], () => {
  picked.value = meaning.value?.id ?? ''
}, { immediate: true })
const draft = ref('')
const previous = ref<PopupDraftIdentity | null>(null)
const floatingRef = ref<HTMLElement | null>(null)
const docked = computed(() => props.state.open ? props.dock?.() ?? null : null)
const textRef = ref<HTMLTextAreaElement | null>(null)
let stopPosition = (): void => {}
let anchorObserver: MutationObserver | null = null
let observedRoot: Element | null = null
let boundAnchor: Element | null = null
let boundWidth = 0
let opener: HTMLElement | null = null
let focusRestored = false

function ticket() {
  return {
    generation: typeof props.state.generation === 'number' ? props.state.generation : Number.NaN,
    annId: props.state.annId,
    epoch: props.state.epoch,
  }
}

// Per annotation, not per popup session: the writer refuses a second save of the same annotation.
const quoting = reactive(new Set<string>())
const quoteBusy = computed(() => quoting.has(props.state.annId))
const notices = shallowReactive(new Map<string, PassageNotice>())
const notice = computed(() => notices.get(props.state.annId))
watch([() => props.state.open, () => props.state.annId], () => notices.clear())

/** Runs one action for the annotation and shows the notice it answers with. */
async function run(annId: string, action: () => unknown) {
  if (quoting.has(annId)) return
  const hadFocus = !!floatingRef.value?.contains(document.activeElement)
  quoting.add(annId)
  let answer: unknown = null
  try {
    answer = await action()
  } catch { /* The host told the user. */ }
  quoting.delete(annId)
  if (!answer || typeof answer !== 'object' || !props.state.open || props.state.annId !== annId) return
  notices.set(annId, answer as PassageNotice)
  await nextTick()
  // The button that was used is gone.
  if (hadFocus && document.activeElement === document.body) {
    (floatingRef.value?.querySelector<HTMLElement>('.pdf-annotation-popup__actions button') ?? textRef.value)?.focus()
  }
}

function quote() {
  const onPassage = props.onPassage
  const annId = props.state.annId
  if (onPassage) void run(annId, () => onPassage(ticket()))
}

function viewerHost(): HTMLElement | null {
  const work = floatingRef.value?.closest('.work-workspace, .work-pdf-pane')
  const viewer = work?.querySelector('[data-prks-role="pdf-viewer"]')
  return viewer instanceof HTMLElement ? viewer : null
}

function rememberOpener() {
  focusRestored = false
  opener = rememberAnnotationPopupOpener()
}

function restoreOpener() {
  if (focusRestored) return
  focusRestored = true
  focusAfterAnnotationPopupClose(opener, viewerHost())
  opener = null
}

function onCommentEnter(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) return
  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat && !readOnly.value) props.onSave(draft.value, ticket())
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing || !props.state.open) return
  if (annotationPopupEscapeYields()) return
  const host = floatingRef.value
  const target = event.target
  if (!host || !(target instanceof Node) || !host.contains(target)) return
  event.preventDefault()
  event.stopPropagation()
  props.onClose(ticket())
}

watch(
  () => [props.state.open, props.state.annId, props.state.epoch, props.state.comment] as const,
  () => {
    const next = props.state
    const wasOpen = previous.value != null
    const identityChanged =
      !previous.value || previous.value.annId !== next.annId || previous.value.epoch !== next.epoch
    if (!wasOpen && next.open) rememberOpener()
    draft.value = popupDraftForSession(previous.value, next, draft.value)
    previous.value = next.open ? { annId: next.annId, epoch: next.epoch } : null
    if (wasOpen && !next.open) restoreOpener()
    if (identityChanged && next.open) {
      void nextTick(() => {
        // A highlight that opened beside a note leaves the note its focus.
        if (textRef.value && focusStaysOnFocusedTile(textRef.value)) textRef.value.focus({ preventScroll: !!docked.value })
      })
    }
  },
  { immediate: true },
)

watch(draft, (text) => {
  props.onDraft?.(text)
}, { immediate: true })

function releasePosition() {
  stopPosition()
  stopPosition = () => {}
  boundAnchor = null
}

function disconnectAnchorWatch() {
  if (anchorObserver) anchorObserver.disconnect()
  anchorObserver = null
  observedRoot = null
}

/** The host is the part of the reader that the annotation list leaves free. */
function bindAnchor(reference: Element) {
  const floating = floatingRef.value
  const host = floating?.parentElement
  if (!floating || !host) return
  if (reference === boundAnchor && host.clientWidth === boundWidth) return
  stopPosition()
  boundAnchor = reference
  boundWidth = host.clientWidth
  stopPosition = bindFloatingPosition(reference, floating, host)
}

/**
 * The list can open the popup before the virtualized page mounts the anchor.
 * Watch the pane until that node exists, and re-bind if a later mount
 * replaces it. The watch ends when the popup closes or this surface unmounts.
 */
function syncAnchor() {
  if (!props.state.open || !floatingRef.value || docked.value) {
    releasePosition()
    disconnectAnchorWatch()
    if (docked.value) floatingRef.value?.removeAttribute('style')
    return
  }
  const reference = props.anchor()
  if (reference) bindAnchor(reference)
  else releasePosition()
  const root = props.boundary()
  if (!(root instanceof Element)) return
  if (root === observedRoot && anchorObserver) return
  disconnectAnchorWatch()
  anchorObserver = new MutationObserver(() => {
    syncAnchor()
  })
  anchorObserver.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-prks-annotation-id'],
  })
  observedRoot = root
}

watch(
  () => [props.state.open, props.state.annId, props.state.epoch, floatingRef.value, docked.value] as const,
  () => {
    boundAnchor = null
    syncAnchor()
  },
  { flush: 'post' },
)

// A move in the document takes the focus from the text.
let writing = false
watch(docked, () => {
  writing = !!floatingRef.value?.contains(document.activeElement)
}, { flush: 'pre' })
watch(docked, () => {
  if (writing && !floatingRef.value?.contains(document.activeElement)) textRef.value?.focus({ preventScroll: true })
}, { flush: 'post' })

watch(
  () => props.state.open,
  (open) => {
    if (open) document.addEventListener('keydown', onDocumentKeydown)
    else document.removeEventListener('keydown', onDocumentKeydown)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDocumentKeydown)
  releasePosition()
  disconnectAnchorWatch()
  if (previous.value) restoreOpener()
})
</script>

<template>
  <Teleport :to="docked" :disabled="!docked">
  <div
    v-if="state.open"
    ref="floatingRef"
    class="pdf-annotation-popup"
    :class="{ 'pdf-annotation-popup--docked': docked }"
    role="dialog"
    :aria-label="t('work.annotations.popup')"
    data-prks-role="pdf-annotation-popup"
    data-no-interaction=""
    :data-prks-owner-tab-id="tabId"
    :data-prks-annotation-id="state.annId"
    :data-prks-popup-epoch="state.epoch"
    @pointerdown.stop
  >
    <div class="pdf-annotation-popup__header">
      <div class="pdf-annotation-popup__heading">
        <label class="pdf-annotation-popup__label" :for="commentId">{{ t('work.annotations.comment') }}</label>
        <div class="pdf-annotation-popup__meta">{{ state.meta }}</div>
      </div>
      <PrksButton v-if="state.deletable && !readOnly" variant="quiet-danger" icon="trash" @click="onDelete(ticket())">
        {{ t('work.annotations.deleteAnnotation') }}
      </PrksButton>
      <PrksButton icon="x" :compact-label="t('common.action.cancel')" @click="onClose(ticket())" />
    </div>
    <textarea
      :id="commentId"
      ref="textRef"
      v-model="draft"
      class="textarea-md pdf-annotation-popup__text"
      data-prks-role="pdf-annotation-popup-text"
      :placeholder="t('work.annotations.commentPlaceholder')"
      :readonly="readOnly"
      @keydown.enter="onCommentEnter"
    ></textarea>
    <fieldset v-if="state.highlight && !readOnly" class="pdf-annotation-popup__meanings">
      <legend class="pdf-annotation-popup__label">{{ t('highlights.legend') }}</legend>
      <label v-for="choice in [...highlightMeanings, null]" :key="choice?.id ?? ''" class="pdf-annotation-popup__meaning">
        <input
          v-model="picked"
          type="radio"
          class="prks-sr-only"
          :name="`${commentId}-meaning`"
          :value="choice?.id ?? ''"
          @change="onMeaning?.(choice, ticket())"
        >
        <HighlightChip :color="choice?.color ?? state.highlight.color" :icon="choice?.icon" />
        <span>{{ choice?.name ?? t('highlights.none') }}</span>
      </label>
    </fieldset>
    <p v-else-if="meaning && state.highlight" class="pdf-annotation-popup__meaning">
      <HighlightChip :color="state.highlight.color" :icon="meaning.icon" />
      <span>{{ meaning.name }}</span>
    </p>
    <p v-if="!readOnly" class="pdf-annotation-popup__notice" role="status">{{ notice?.message }}</p>
    <div v-if="!readOnly" class="pdf-annotation-popup__actions">
      <PrksButton
        v-for="action in notice?.actions"
        :key="action.label"
        :busy="quoteBusy"
        @click="run(state.annId, action.run)"
      >{{ action.label }}</PrksButton>
      <PrksButton
        v-if="onPassage && state.quotable && !notice"
        data-prks-role="pdf-annotation-popup-passage"
        :busy="quoteBusy"
        :busy-label="t('passages.capture.busy')"
        @click="quote"
      >{{ t('passages.capture.action') }}</PrksButton>
      <PrksButton
        variant="primary"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        @click="onSave(draft, ticket())"
      >{{ t('work.annotations.saveComment') }}</PrksButton>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
.pdf-annotation-popup.pdf-annotation-popup--docked {
  position: static;
  width: auto;
  max-height: var(--comment-margin-height, none);
}
.pdf-annotation-popup--docked .pdf-annotation-popup__header { flex-wrap: nowrap; }
.pdf-annotation-popup__meanings {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
  gap: 0 var(--space-xs);
  min-width: 0;
  margin: var(--space-sm) 0 0;
  padding: 0;
  border: 0;
}
.pdf-annotation-popup__notice {
  margin: var(--space-sm) 0 0;
  font-size: var(--text-sm);
}
.pdf-annotation-popup__notice:empty { margin: 0; }
.pdf-annotation-popup__meaning {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  min-width: 0;
  min-height: var(--control-height-md);
  margin: 0;
  padding: 2px var(--space-xs);
  font-size: var(--text-sm);
  font-weight: var(--weight-normal);
  overflow-wrap: anywhere;
}
label.pdf-annotation-popup__meaning {
  position: relative;
  cursor: pointer;
}
label.pdf-annotation-popup__meaning:hover { background: var(--hover-overlay); }
label.pdf-annotation-popup__meaning:has(:checked) {
  background: var(--surface-selected);
  font-weight: 600;
}
label.pdf-annotation-popup__meaning:has(:focus-visible) {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
@media (any-pointer: coarse) {
  label.pdf-annotation-popup__meaning { min-height: 44px; }
}
</style>
