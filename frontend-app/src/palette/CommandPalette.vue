<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, onMounted, onUpdated, ref, watch } from 'vue'
import PrksButton from '../components/PrksButton.vue'
import type { PaletteView } from './types'
import { t } from '../i18n'

const CLOSED: PaletteView = {
  open: false,
  title: t('components.palette.title'),
  placeholder: t('components.palette.placeholder'),
  query: '',
  scope: 'all',
  navigationTarget: 'current',
  createMode: false,
  activeIndex: 0,
  activeDescendant: '',
  rows: [],
  status: '',
  hints: '',
  showHints: false,
  revision: 0,
}

const view = ref<PaletteView>(CLOSED)
const narrow = ref(true)
const actionLabel = computed(() => narrow.value ? t('palette.tabAction') : t('palette.splitAction'))
const rootEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)
let stopSubscribe: (() => void) | null = null

function readView(): PaletteView {
  const read = window.prksCommandPaletteView
  if (typeof read !== 'function') return CLOSED
  return read()
}

function iconHtml(name: string): string {
  return window.prksIcon?.(name || 'search', { size: 'sm' }) ?? ''
}

function refreshIcons(): void {
  window.prksRefreshIcons?.(rootEl.value)
}

function ownsFocus(): boolean {
  return view.value.open && !window.prksIsModalConfirmOpen?.() && !window.prksIsModalUnsavedConfirmOpen?.()
}

// Focus before the next task, or a key typed right after opening lands on
// the previous element.
function focusInput(): void {
  void nextTick(() => {
    if (!ownsFocus()) return
    inputEl.value?.focus()
  })
}

function revealActive(): void {
  if (!view.value.open || !view.value.activeDescendant) return
  const el = document.getElementById(view.value.activeDescendant)
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'nearest' })
  }
}

function onInput(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  window.prksCommandPaletteSetQuery?.(target.value)
}

function onInputKeydown(event: KeyboardEvent): void {
  window.prksCommandPaletteHandleKey?.(event)
}

function clearQuery(): void {
  window.prksCommandPaletteSetQuery?.('')
  inputEl.value?.focus()
}

function closePalette(): void {
  window.prksCloseCommandPalette?.()
}

function cycleFocus(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.defaultPrevented || !ownsFocus()) return
  const dialog = rootEl.value
  if (!dialog) return
  const controls = dialog.querySelectorAll<HTMLElement>('input, button:enabled')
  if (!controls.length) return
  const first = controls[0]
  const last = controls[controls.length - 1]
  const active = document.activeElement
  if (dialog.contains(active) && active !== (event.shiftKey ? first : last)) return
  event.preventDefault()
  event.stopPropagation()
  const next = event.shiftKey ? last : first
  next?.focus()
}

// A late catalog can replace the active result and remove its focused action.
// Only recover orphaned focus. Closing or focusing a different control wins.
let focusedBeforeUpdate: Element | null = null
onBeforeUpdate(() => {
  const active = document.activeElement
  focusedBeforeUpdate = rootEl.value?.contains(active) ? active : null
})
onUpdated(() => {
  const previous = focusedBeforeUpdate
  focusedBeforeUpdate = null
  if (previous && !previous.isConnected && document.activeElement === document.body && ownsFocus()) {
    inputEl.value?.focus()
  }
})

function openBeside(): void {
  const row = view.value.rows[view.value.activeIndex]
  if (row?.canSplit) window.prksCommandPaletteActivateFromPointer?.(row.index, narrow.value ? { ctrlKey: true } : { altKey: true })
}

function onOptionClick(index: number, event: MouseEvent): void {
  window.prksCommandPaletteActivateFromPointer?.(index, event)
}

onMounted(() => {
  view.value = readView()
  const subscribe = window.prksCommandPaletteSubscribe
  if (typeof subscribe === 'function') {
    stopSubscribe = subscribe((next) => {
      view.value = next
    })
  }
  refreshIcons()
  if (view.value.open) focusInput()
})

onBeforeUnmount(() => {
  stopSubscribe?.()
  stopSubscribe = null
})

watch(
  () => view.value.open,
  (open, was, onCleanup) => {
    if (!open) return
    document.addEventListener('keydown', cycleFocus, true)
    // The workspace publishes its current canvas state immediately and on each transition.
    const stop = window.prksWorkspaceSubscribe?.((projection) => {
      narrow.value = projection.narrowFallback
    })
    onCleanup(() => {
      document.removeEventListener('keydown', cycleFocus, true)
      stop?.()
    })
    if (!was) focusInput()
  },
)

watch(
  () => [view.value.revision, view.value.activeIndex] as const,
  ([, index], previous) => {
    void nextTick(() => {
      refreshIcons()
      const indexMoved = previous != null && previous[1] !== index
      if (indexMoved) {
        revealActive()
        return
      }
      const list = document.getElementById('prks-command-palette-results')
      if (list) list.scrollTop = 0
    })
  },
)
</script>

<template>
  <Teleport to="body">
    <div
      id="prks-command-palette"
      ref="rootEl"
      class="prks-command-palette"
      :class="{ 'prks-command-palette--create': view.createMode }"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prks-command-palette-title"
      :hidden="view.open ? undefined : true"
    >
      <div class="prks-command-palette__scrim" data-palette-dismiss="1" @click="closePalette"></div>
      <div class="prks-command-palette__panel">
        <h2
          id="prks-command-palette-title"
          class="prks-command-palette__title"
          :class="{ 'prks-sr-only': !view.createMode && view.navigationTarget === 'current' }"
          v-text="view.title"
        ></h2>
        <div class="prks-command-palette__toolbar">
          <div class="prks-command-palette__input-row">
            <span class="prks-command-palette__input-icon" aria-hidden="true" v-html="iconHtml('search')"></span>
            <input
              id="prks-command-palette-input"
              ref="inputEl"
              type="text"
              role="combobox"
              aria-labelledby="prks-command-palette-title"
              aria-autocomplete="list"
              :aria-expanded="view.open ? 'true' : 'false'"
              aria-controls="prks-command-palette-results"
              :aria-activedescendant="view.activeDescendant || undefined"
              autocomplete="off"
              spellcheck="false"
              :placeholder="view.placeholder"
              :value="view.query"
              @input="onInput"
              @keydown="onInputKeydown"
            />
            <PrksButton
              v-if="view.query"
              variant="ghost"
              icon="delete"
              :compact-label="t('common.clearSearch')"
              data-palette-clear
              @click="clearQuery"
            />
          </div>
          <PrksButton
            variant="ghost"
            icon="x"
            :compact-label="t('common.action.close')"
            data-palette-close
            @click="closePalette"
          />
        </div>
        <div id="prks-command-palette-results" class="prks-command-palette__results" role="listbox">
          <template v-for="row in view.rows" :key="row.index + ':' + row.id">
            <div
              v-if="row.heading && !(view.createMode && row.section === 'create')"
              class="prks-command-palette__heading"
              role="presentation"
              v-text="row.heading"
            ></div>
            <div
              :id="'prks-palette-opt-' + row.index"
              class="prks-command-palette__option"
              :class="{ 'is-active': row.index === view.activeIndex, 'prks-command-palette__scope': row.shortLabel, 'palette-identifier': row.section === 'identifier' }"
              role="option"
              :aria-label="row.shortLabel ? row.label : undefined"
              :aria-selected="row.index === view.activeIndex ? 'true' : 'false'"
              @mousedown.prevent
              @click="onOptionClick(row.index, $event)"
            >
              <span class="prks-command-palette__option-icon" v-html="iconHtml(row.icon)"></span>
              <span class="prks-command-palette__option-text">
                <span class="prks-command-palette__option-label" :title="row.label" v-text="row.shortLabel || row.label"></span>
                <span v-if="row.subtitle" class="prks-command-palette__sub" v-text="row.subtitle"></span>
                <span v-if="row.note" class="prks-command-palette__sub" v-text="row.note"></span>
              </span>
              <span v-if="row.action" class="palette-action"><span v-if="row.actionAdds" aria-hidden="true">+</span>{{ row.action }}</span>
            </div>
          </template>
        </div>
        <div v-if="view.rows[view.activeIndex]?.canSplit" class="palette-target">
          <span :title="view.rows[view.activeIndex]?.label">{{ view.rows[view.activeIndex]?.label }}</span>
          <PrksButton :icon="narrow ? 'square-plus' : 'columns-2'" @click="openBeside">
            <span :title="actionLabel">{{ actionLabel }}</span>
          </PrksButton>
        </div>
        <p
          id="prks-command-palette-status"
          class="prks-command-palette__status"
          :class="{ 'prks-sr-only': view.statusQuiet }"
          role="status"
          aria-live="polite"
          v-text="view.status"
        ></p>
        <p
          id="prks-command-palette-hints"
          class="prks-command-palette__hints"
          :hidden="view.showHints ? undefined : true"
        >
          <span class="prks-command-palette__keys" v-text="view.hints"></span>
          <span class="prks-command-palette__here" v-text="view.orientation"></span>
        </p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.palette-identifier .prks-command-palette__option-label,
.palette-identifier .prks-command-palette__sub {
  white-space: normal;
  overflow-wrap: anywhere;
}
.palette-action {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  padding: var(--space-xs) var(--space-sm);
  background: var(--accent-strong);
  color: var(--text-inverse);
  font-size: var(--text-sm);
  font-weight: 600;
}
.palette-target {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-md);
  padding: var(--space-sm) var(--space-lg);
  background: var(--surface-selected);
  overflow-wrap: anywhere;
}
.palette-target > span { min-width: 0; max-height: 4.5em; overflow: auto; font-size: var(--text-sm); }
.palette-target > button { max-width: 55%; white-space: normal; }
.prks-reduced-dialog-viewport .palette-target {
  padding: var(--space-xs) var(--space-sm);
  gap: var(--space-sm);
}
.prks-reduced-dialog-viewport .palette-target > span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.prks-reduced-dialog-viewport .palette-target > button {
  flex: none;
  white-space: nowrap;
}
.prks-reduced-dialog-viewport .palette-target > button > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
