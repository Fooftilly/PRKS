<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { bindFloatingPosition } from '../../floating/bind-floating-position'
import { popupDraftForSession, type PopupDraftIdentity } from './pdf-annotation-popup-draft'
import {
  annotationPopupEscapeYields,
  focusAfterAnnotationPopupClose,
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
}

const props = defineProps<{
  state: AnnotationPopupView
  tabId: string
  anchor: () => HTMLElement | null
  boundary: () => HTMLElement | null
  onDraft?: (text: string) => void
  onSave: (text: string, ticket: { generation: number; annId: string; epoch: number }) => void
  onClose: (ticket: { generation: number; annId: string; epoch: number }) => void
  onDelete: (ticket: { generation: number; annId: string; epoch: number }) => void
  /**
   * Saves the text the annotation marks as a Passage. Absent when the host
   * cannot save Passages. The action stays busy until a returned promise settles.
   */
  onPassage?: (ticket: { generation: number; annId: string; epoch: number }) => unknown
}>()

const commentId = computed(() => `prks-pdf-comment-${props.tabId}`)
const draft = ref('')
const previous = ref<PopupDraftIdentity | null>(null)
const floatingRef = ref<HTMLElement | null>(null)
const textRef = ref<HTMLTextAreaElement | null>(null)
let stopPosition = (): void => {}
let anchorObserver: MutationObserver | null = null
let observedRoot: Element | null = null
let boundAnchor: Element | null = null
let drawerClipped = false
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

function quote() {
  const onPassage = props.onPassage
  const annId = props.state.annId
  if (!onPassage || quoting.has(annId)) return
  quoting.add(annId)
  let answer: unknown
  try {
    answer = onPassage(ticket())
  } catch {
    answer = null
  }
  void Promise.resolve(answer)
    .catch(() => {})
    .then(() => {
      quoting.delete(annId)
    })
}

function viewerHost(): HTMLElement | null {
  const pane = floatingRef.value?.closest('.work-pdf-pane')
  const viewer = pane?.querySelector('[data-prks-role="pdf-viewer"]')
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
  if (!event.repeat) props.onSave(draft.value, ticket())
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
        textRef.value?.focus()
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
  drawerClipped = false
}

function disconnectAnchorWatch() {
  if (anchorObserver) anchorObserver.disconnect()
  anchorObserver = null
  observedRoot = null
}

function collisionBoundary() {
  const pane = props.boundary()
  if (!(pane instanceof HTMLElement)) return pane
  const drawer = pane.querySelector('[data-prks-role="pdf-annotation-drawer"]')
  if (!(drawer instanceof HTMLElement)) return pane
  const paneRect = pane.getBoundingClientRect()
  const drawerRect = drawer.getBoundingClientRect()
  const width = drawerRect.left - paneRect.left
  if (width < 160) return pane
  return {
    x: paneRect.left,
    y: paneRect.top,
    width,
    height: paneRect.height,
  }
}

function bindAnchor(reference: Element) {
  if (!floatingRef.value) return
  const pane = props.boundary()
  const clipped = pane instanceof HTMLElement && collisionBoundary() !== pane
  if (reference === boundAnchor && clipped === drawerClipped) return
  stopPosition()
  boundAnchor = reference
  drawerClipped = clipped
  stopPosition = bindFloatingPosition(reference, floatingRef.value, collisionBoundary)
}

/**
 * The list can open the popup before the virtualized page mounts the anchor.
 * Watch the pane until that node exists, and re-bind if a later mount
 * replaces it. The watch ends when the popup closes or this surface unmounts.
 */
function syncAnchor() {
  if (!props.state.open || !floatingRef.value) {
    releasePosition()
    disconnectAnchorWatch()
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
  () => [props.state.open, props.state.annId, props.state.epoch, floatingRef.value] as const,
  () => {
    boundAnchor = null
    syncAnchor()
  },
  { flush: 'post' },
)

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
  <div
    v-if="state.open"
    ref="floatingRef"
    class="pdf-annotation-popup"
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
      <PrksButton
        v-if="state.deletable"
        variant="quiet-danger"
        icon="trash"
        :compact-label="t('work.annotations.deleteAnnotation')"
        @click="onDelete(ticket())"
      />
      <PrksButton icon="x" :compact-label="t('common.action.cancel')" @click="onClose(ticket())" />
    </div>
    <textarea
      :id="commentId"
      ref="textRef"
      v-model="draft"
      class="textarea-md pdf-annotation-popup__text"
      data-prks-role="pdf-annotation-popup-text"
      :placeholder="t('work.annotations.commentPlaceholder')"
      @keydown.enter="onCommentEnter"
    ></textarea>
    <div class="pdf-annotation-popup__actions">
      <PrksButton
        v-if="onPassage && state.quotable"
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
</template>
