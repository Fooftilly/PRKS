<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, ref, shallowReactive, watch } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksButton from '../../components/PrksButton.vue'
import { nameFilterKey } from '../name-filter'
import {
  annotationPopupEscapeYields,
  focusAfterAnnotationPopupClose,
  rememberAnnotationPopupOpener,
} from './pdf-annotation-popup-focus'
import type { WorkPdfAnnotationDrawerItem } from './pdf-adapter'

export interface AnnotationDrawerView {
  open: boolean
  epoch: number
  viewerToken: number
  selectedId: string
  status: string
  published: boolean
  items: WorkPdfAnnotationDrawerItem[]
  generation: number | null
  pinned?: boolean
  width?: number
  layoutWidth?: number
  minWidth?: number
  maxWidth?: number
  interactionMax?: number
  defaultWidth?: number
  placement?: 'closed' | 'overlay' | 'pinned' | 'sheet'
  pinEnabled?: boolean
}

const props = defineProps<{
  state: AnnotationDrawerView
  tabId: string
  onClose: (ticket: { generation: number; epoch: number; viewerToken: number }) => void
  onJump: (annId: string, ticket: { generation: number; epoch: number; viewerToken: number }) => void
  onEdit: (annId: string, ticket: { generation: number; epoch: number; viewerToken: number }) => void
  onDelete: (
    annId: string,
    ticket: { generation: number; epoch: number; viewerToken: number },
  ) => Promise<boolean> | boolean | void
  onCopy: (
    annId: string,
    ticket: { generation: number; epoch: number; viewerToken: number },
  ) => Promise<boolean>
  onPin?: (pinned: boolean, ticket: { generation: number; epoch: number; viewerToken: number }) => void
  onResize?: (
    width: number,
    ticket: { generation: number; epoch: number; viewerToken: number },
    options: { persist: boolean; preview?: boolean; cancel?: boolean },
  ) => void
}>()

const panelRef = ref<HTMLElement | null>(null)
const closeRef = ref<{ focus: () => void } | null>(null)
const resizeRef = ref<HTMLElement | null>(null)
const findRef = ref<{ focus: () => void } | null>(null)
const listRef = ref<HTMLElement | null>(null)
const filterId = computed(() => `prks-pdf-find-annotations-${props.tabId}`)
const finding = ref(false)
const query = ref('')
const term = computed(() => query.value.trim() ? nameFilterKey(query.value) : '')
const matches = computed(() => {
  const needle = term.value
  if (!needle) return props.state.items
  return props.state.items.filter(item =>
    [item.pageLabel, item.text, item.comment, ...item.metadataLabels].some(value =>
      nameFilterKey(value).includes(needle),
    ),
  )
})

watch(term, () => {
  if (listRef.value) listRef.value.scrollTop = 0
})

// A refreshed row that stops matching unmounts the focused control with it.
watch(matches, (next) => {
  const active = document.activeElement
  const row = active instanceof Element ? active.closest<HTMLElement>('.annotation-row') : null
  if (!row || !listRef.value?.contains(row) || next.some(item => item.id === row.dataset.annId)) return
  void nextTick(() => {
    const now = document.activeElement
    if (!props.state.open || (now && now !== document.body)) return
    const field = panelRef.value?.querySelector<HTMLInputElement>('input[type="search"]')
    if (field) field.focus()
    else (findRef.value ?? closeRef.value)?.focus()
  })
}, { flush: 'pre' })

function openFilter() {
  finding.value = true
  void nextTick(() => panelRef.value?.querySelector<HTMLInputElement>('input[type="search"]')?.focus())
}

function closeFilter() {
  finding.value = false
  query.value = ''
  void nextTick(() => (findRef.value ?? closeRef.value)?.focus())
}

function focusResults() {
  const first = listRef.value?.querySelector<HTMLButtonElement>('.annotation-row__page-jump')
  if (first) first.focus()
  else closeRef.value?.focus()
}

const wasOpen = ref(false)
let opener: HTMLElement | null = null
let focusRestored = false

function ticket() {
  return {
    generation: typeof props.state.generation === 'number' ? props.state.generation : Number.NaN,
    epoch: props.state.epoch,
    viewerToken: props.state.viewerToken,
  }
}

function displayedWidth() {
  const layout = props.state.layoutWidth
  if (typeof layout === 'number' && Number.isFinite(layout)) return layout
  return props.state.width || props.state.defaultWidth || 352
}

function interactionMax() {
  const max = props.state.interactionMax
  if (typeof max === 'number' && Number.isFinite(max)) return max
  return props.state.maxWidth || 480
}

function actuallyPinned() {
  return props.state.placement === 'pinned'
}

function pinDrawer() {
  const pinnedNow = actuallyPinned()
  if (!pinnedNow && !props.state.pinEnabled) return
  const captured = ticket()
  props.onPin?.(!pinnedNow, captured)
}

interface DrawerWidthTicket {
  generation: number
  epoch: number
  viewerToken: number
}

type DrawerWidthBinding = {
  release: () => void
  refresh: () => void
}

let drawerWidthBinding: DrawerWidthBinding | null = null

function clearDrawerWidth() {
  if (!drawerWidthBinding) return
  const release = drawerWidthBinding.release
  drawerWidthBinding = null
  release()
}

function refreshDrawerWidth() {
  drawerWidthBinding?.refresh()
}

function bindDrawerWidth(el: unknown) {
  clearDrawerWidth()
  if (!(el instanceof HTMLElement)) return
  const bind = (
    window as Window & {
      prksBindDrawerWidthSeparator?: (
        element: HTMLElement,
        cfg: {
          getWidth: () => number
          getMin: () => number
          getMax: () => number
          getDefault: () => number
          capture: () => DrawerWidthTicket
          onPreview: (width: number, captured: DrawerWidthTicket) => void
          onCommit: (width: number, captured: DrawerWidthTicket) => void
          onCancel: (width: number, captured: DrawerWidthTicket) => void
        },
      ) => DrawerWidthBinding
    }
  ).prksBindDrawerWidthSeparator
  if (typeof bind !== 'function') return
  const binding = bind(el, {
    getWidth: () => displayedWidth(),
    getMin: () => props.state.minWidth || 240,
    getMax: () => interactionMax(),
    getDefault: () => props.state.defaultWidth || 352,
    capture: () => ticket(),
    onPreview: (width, captured) => {
      props.onResize?.(width, captured, { persist: false, preview: true })
    },
    onCommit: (width, captured) => {
      props.onResize?.(width, captured, { persist: true })
    },
    onCancel: (width, captured) => {
      props.onResize?.(width, captured, { persist: false, cancel: true })
    },
  })
  if (!binding || typeof binding.release !== 'function' || typeof binding.refresh !== 'function') return
  drawerWidthBinding = binding
}

function viewerHost(): HTMLElement | null {
  const pane = panelRef.value?.closest('.work-pdf-pane')
  const viewer = pane?.querySelector('[data-prks-role="pdf-viewer"]')
  return viewer instanceof HTMLElement ? viewer : null
}

function restoreOpener() {
  if (focusRestored) return
  focusRestored = true
  focusAfterAnnotationPopupClose(opener, viewerHost())
  opener = null
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing || !props.state.open) return
  if (annotationPopupEscapeYields()) return
  const host = panelRef.value
  const target = event.target
  if (!host || !(target instanceof Node) || !host.contains(target)) return
  event.preventDefault()
  event.stopPropagation()
  if (finding.value) closeFilter()
  else props.onClose(ticket())
}

function deleteFocusAlreadyRestored(): boolean {
  const active = document.activeElement
  return active instanceof HTMLElement && active.classList.contains('annotation-row__delete')
}

const deleting = ref(new Set<string>())

async function deleteAnnotation(event: MouseEvent, annId: string) {
  if (deleting.value.has(annId)) return
  const button = event.currentTarget
  // Let the modal capture the focused opener before the button becomes disabled.
  const pending = props.onDelete(annId, ticket())
  const busy = deleting.value
  busy.add(annId)
  try {
    await pending
  } finally {
    busy.delete(annId)
    // Wait for PrksButton to enable the opener before restoring focus.
    await nextTick()
    if (button instanceof HTMLButtonElement && button.isConnected && !deleteFocusAlreadyRestored()) {
      focusAfterAnnotationPopupClose(button, null)
    }
  }
}

type CopyFeedback = { ok?: boolean; timer?: number }
const copies = shallowReactive(new Map<string, CopyFeedback>())

function copyLabel(annId: string) {
  const ok = copies.get(annId)?.ok
  if (ok === undefined) return t('work.annotations.copyLink')
  return ok ? t('common.status.copied') : t('common.status.copyFailed')
}

async function copyLink(annId: string) {
  window.clearTimeout(copies.get(annId)?.timer)
  const attempt = {}
  copies.set(annId, attempt)
  const ok = await props.onCopy(annId, ticket())
  // The drawer may have closed or a newer copy may have finished first.
  if (copies.get(annId) !== attempt) return
  const timer = window.setTimeout(() => copies.delete(annId), 1200)
  copies.set(annId, { ok, timer })
}

function resetActions() {
  const held = finding.value && !!panelRef.value?.contains(document.activeElement)
  finding.value = false
  query.value = ''
  for (const { timer } of copies.values()) window.clearTimeout(timer)
  copies.clear()
  deleting.value = new Set()
  if (held) void nextTick(() => { if (props.state.open) (findRef.value ?? closeRef.value)?.focus() })
}

watch([() => props.state.viewerToken, () => props.state.generation, () => props.tabId], resetActions)

watch(
  () => props.state.open,
  (open) => {
    if (open && !wasOpen.value) {
      focusRestored = false
      opener = rememberAnnotationPopupOpener()
      document.addEventListener('keydown', onDocumentKeydown)
      void nextTick(() => {
        if (!props.state.open) return
        closeRef.value?.focus()
      })
    } else if (!open && wasOpen.value) {
      resetActions()
      document.removeEventListener('keydown', onDocumentKeydown)
      restoreOpener()
    }
    wasOpen.value = open
  },
  { immediate: true },
)

watch(resizeRef, (el) => {
  bindDrawerWidth(el)
}, { flush: 'post' })

watch(
  () => [
    props.state.layoutWidth,
    props.state.interactionMax,
    props.state.minWidth,
    props.state.maxWidth,
  ],
  () => {
    refreshDrawerWidth()
  },
)

onBeforeUnmount(() => {
  resetActions()
  clearDrawerWidth()
  document.removeEventListener('keydown', onDocumentKeydown)
  if (wasOpen.value) restoreOpener()
})
</script>

<template>
  <aside
    v-if="state.open"
    ref="panelRef"
    class="pdf-annotation-drawer"
    :role="state.placement === 'pinned' ? 'complementary' : 'dialog'"
    :aria-label="t('work.annotations.drawer')"
    data-prks-role="pdf-annotation-drawer"
    data-no-interaction=""
    :data-prks-owner-tab-id="tabId"
    :data-prks-drawer-epoch="state.epoch"
    :data-prks-drawer-placement="state.placement || 'overlay'"
    :data-prks-list-published="state.published ? 'true' : 'false'"
    @pointerdown.stop
  >
    <div
      v-if="state.placement !== 'sheet'"
      ref="resizeRef"
      class="pdf-annotation-drawer__resize"
    />
    <header class="pdf-annotation-drawer__header">
      <PrksButton
        v-if="finding"
        icon="arrow-left"
        :compact-label="t('common.action.back')"
        @click="closeFilter"
      />
      <PrksNameFilter
        v-if="finding"
        v-model="query"
        :input-id="filterId"
        :label="t('work.annotations.find')"
        :placeholder="t('work.annotations.find')"
        @submit="focusResults"
      />
      <h3 v-else class="pdf-annotation-drawer__title">{{ t('work.annotations.heading') }}</h3>
      <PrksButton
        v-if="!finding"
        size="sm"
        :compact-label="actuallyPinned() ? t('work.annotations.unpin') : t('work.annotations.pin')"
        :icon="actuallyPinned() ? 'pin-off' : 'pin'"
        :aria-pressed="actuallyPinned() ? 'true' : 'false'"
        :disabled="!actuallyPinned() && !state.pinEnabled"
        :title="actuallyPinned() ? t('work.annotations.unpinTitle') : (state.pinEnabled ? t('work.annotations.pinTitle') : t('work.annotations.pinNarrow'))"
        @click="pinDrawer()"
      />
      <PrksButton
        v-if="!finding && state.items.length > 1"
        ref="findRef"
        icon="search"
        :compact-label="t('work.annotations.find')"
        @click="openFilter"
      />
      <PrksButton
        ref="closeRef"
        size="sm"
        icon="x"
        :compact-label="t('common.action.close')"
        @click="onClose(ticket())"
      />
    </header>
    <div class="annotation-list-status" role="status">
      {{ term ? t('components.scopeLine.matching', { shown: matches.length, total: state.items.length }) : state.status }}
    </div>
    <div ref="listRef" class="pdf-annotation-drawer__list annotation-fallback-list" role="list">
      <p v-if="state.items.length === 0" class="pdf-annotation-drawer__empty">{{ t('work.annotations.empty') }}</p>
      <p v-else-if="!matches.length" class="pdf-annotation-drawer__empty">{{ t('common.noResults') }}</p>
      <div
        v-for="item in matches"
        :key="item.id"
        class="annotation-row"
        role="listitem"
        tabindex="0"
        :data-ann-id="item.id"
        :aria-current="state.selectedId === item.id ? 'true' : undefined"
        @keydown.enter.self.prevent="onJump(item.id, ticket())"
        @keydown.space.self.prevent="onJump(item.id, ticket())"
        :data-selected="state.selectedId === item.id ? 'true' : 'false'"
      >
        <div class="annotation-row__header">
          <button type="button" class="annotation-row__page-jump" @click="onJump(item.id, ticket())">
            {{ item.pageLabel }}
          </button>
          <PrksButton
            size="sm"
            class="annotation-row__copy-link"
            :icon="copies.get(item.id)?.ok === true ? 'check' : 'link'"
            :compact-label="copies.get(item.id)?.ok === false ? undefined : copyLabel(item.id)"
            :title="copies.get(item.id)?.ok === undefined ? t('work.annotations.copyLinkTitle') : copyLabel(item.id)"
            aria-live="polite"
            @click="copyLink(item.id)"
          >{{ copyLabel(item.id) }}</PrksButton>
          <PrksButton
            class="annotation-row__edit-comment"
            icon="message-square"
            :compact-label="t('work.annotations.editComment')"
            @click="onEdit(item.id, ticket())"
          />
          <PrksButton
            class="annotation-row__delete"
            variant="quiet-danger"
            icon="trash"
            :busy="deleting.has(item.id)"
            :busy-label="t('work.annotations.deleting')"
            :compact-label="t('work.annotations.delete')"
            @click="deleteAnnotation($event, item.id)"
          />
        </div>
        <button type="button" class="annotation-row__jump" @click="onJump(item.id, ticket())">
          <span class="annotation-row__text">{{ item.text }}</span>
        </button>
        <div v-if="item.comment" class="annotation-row__comment">{{ item.comment }}</div>
        <div v-if="item.metadataLabels.length" class="annotation-row__metadata">
          <span v-for="label in item.metadataLabels" :key="label">{{ label }}</span>
        </div>
      </div>
    </div>
  </aside>
</template>
