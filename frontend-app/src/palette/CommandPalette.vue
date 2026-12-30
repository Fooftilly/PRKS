<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, onMounted, onUpdated, ref, watch } from 'vue'
import PrksButton from '../components/PrksButton.vue'
import PrksKey from '../components/PrksKey.vue'
import { ALT_KEY, MOD_KEY } from '../features/shortcuts/platform-keys'
import type { PaletteRowView, PaletteView } from './types'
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
  showHints: false,
  revision: 0,
}

const view = ref<PaletteView>(CLOSED)
const narrow = ref(true)
const actionLabel = computed(() => narrow.value ? t('palette.tabAction') : t('palette.splitAction'))
const rootEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)
let stopSubscribe: (() => void) | null = null

const createOnly = (row: PaletteRowView) => view.value.createMode && row.section === 'create'
/** The rows under one heading. A heading that comes again starts a new group. */
const groups = computed(() => {
  const all: { key: string, heading: string, clears: boolean, rows: PaletteRowView[] }[] = []
  for (const row of view.value.rows) {
    if (row.heading || !all.length) {
      all.push({ key: `${all.length}-${row.section}`, heading: createOnly(row) ? '' : row.heading, clears: row.clears === true, rows: [] })
    }
    all.at(-1)!.rows.push(row)
  }
  return all.map((group, index) => ({ ...group, id: `prks-palette-group-${index}` }))
})
const active = computed(() => view.value.rows[view.value.activeIndex])
const enterKey = { sign: '↵', name: t('shortcuts.key.enter') }
const hints = computed(() => {
  const can = active.value?.hints
  if (!can) return []
  return [
    ...(can.enter ? [{ label: t(can.enter === 'open' ? 'palette.hint.open' : 'palette.hint.choose'), keys: [enterKey] }] : []),
    ...(can.newTab ? [{ label: t('palette.tabAction'), keys: [{ sign: MOD_KEY }, enterKey] }] : []),
    // A narrow workspace opens no second pane.
    ...(can.split && !narrow.value ? [{ label: t('palette.splitAction'), keys: [{ sign: ALT_KEY }, enterKey] }] : []),
  ]
})

function clearSearches(): void {
  window.prksCommandPaletteClearSearches?.()
}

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
  const row = active.value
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
              aria-controls="prks-command-palette-listbox"
              :aria-describedby="view.showHints ? 'prks-command-palette-hints' : undefined"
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
        <!-- A listbox owns options and groups only, so the Clear button beside a heading stays out of it. -->
        <div
          id="prks-command-palette-listbox"
          role="listbox"
          aria-labelledby="prks-command-palette-title"
          :aria-owns="groups.length ? groups.map((group) => group.id).join(' ') : undefined"
        ></div>
        <div id="prks-command-palette-results" class="prks-command-palette__results">
          <template v-for="group in groups" :key="group.key">
            <div v-if="group.heading" class="prks-command-palette__heading">
              <span :id="group.id + '-label'">{{ group.heading }}</span>
              <button v-if="group.clears" type="button" class="palette-clear" :aria-label="t('palette.clearSearches')" @click="clearSearches">{{ t('palette.clear') }}</button>
            </div>
            <div :id="group.id" class="palette-group" role="group" :aria-labelledby="group.heading ? group.id + '-label' : undefined" :aria-label="group.heading ? undefined : view.title">
              <div
                v-for="row in group.rows"
                :id="'prks-palette-opt-' + row.index"
                :key="row.index + ':' + row.id"
                class="prks-command-palette__option"
                :class="{ 'is-active': row.index === view.activeIndex, 'prks-command-palette__scope': row.shortLabel, 'palette-identifier': row.section === 'identifier' }"
                role="option"
                :aria-label="row.shortLabel ? row.label : undefined"
                :aria-selected="row.index === view.activeIndex ? 'true' : 'false'"
                :aria-disabled="row.unavailable ? 'true' : undefined"
                @mousedown.prevent
                @click="onOptionClick(row.index, $event)"
              >
                <span class="prks-command-palette__option-icon" :data-prks-color="row.color || undefined" v-html="iconHtml(row.icon)"></span>
                <span class="prks-command-palette__option-text">
                  <span class="prks-command-palette__option-label" :title="row.label" v-text="row.shortLabel || row.label"></span>
                  <span v-if="row.subtitle" class="prks-command-palette__sub" v-text="row.subtitle"></span>
                  <span v-if="row.note" class="prks-command-palette__sub" v-text="row.note"></span>
                </span>
                <span v-if="row.action" class="palette-action"><span v-if="row.actionAdds" aria-hidden="true">+</span>{{ row.action }}</span>
                <span v-if="row.detail" class="palette-detail">{{ row.detail }}</span>
              </div>
            </div>
          </template>
        </div>
        <div v-if="active?.canSplit" class="palette-target">
          <span :title="active.label">{{ active.label }}</span>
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
        <p class="prks-sr-only" role="status">{{ view.count }}</p>
        <div
          id="prks-command-palette-hints"
          class="prks-command-palette__hints"
          :hidden="view.showHints ? undefined : true"
        >
          <span class="prks-command-palette__keys palette-keys">
            <span v-for="hint in hints" :key="hint.label" class="palette-hint">
              <PrksKey v-for="key in hint.keys" :key="key.sign" v-bind="key" />{{ hint.label }}
            </span>
            <span v-if="view.rows.length > 1" class="palette-hint palette-hint--move">
              <PrksKey sign="↑" :name="t('shortcuts.key.arrows')" /><PrksKey sign="↓" aria-hidden="true" />{{ t('palette.hint.move') }}
            </span>
            <span v-if="view.hints" class="palette-hint">{{ view.hints }}</span>
          </span>
          <span class="prks-command-palette__here" v-text="view.orientation"></span>
        </div>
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
.palette-group {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-auto-rows: max-content;
}
.palette-group > :not(.prks-command-palette__scope) { grid-column: 1 / -1; }
.palette-group > [aria-disabled] { color: var(--text-secondary); cursor: default; }
.prks-command-palette__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.palette-clear {
  padding: 2px var(--space-sm);
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 500;
  letter-spacing: normal;
  text-transform: none;
  cursor: pointer;
}
.palette-clear:hover { color: var(--text-primary); }
.palette-detail {
  flex: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 400;
}
.palette-keys {
  display: flex;
  gap: var(--space-lg);
  align-items: center;
}
.palette-hint {
  display: inline-flex;
  gap: var(--space-xs);
  align-items: center;
}
.palette-hint--move { margin-inline-start: auto; }
@media (max-width: 900px), (any-pointer: coarse) {
  .palette-clear { min-height: 44px; }
}
@media (max-width: 640px) {
  .palette-keys { display: none; }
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
