<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { pageHasKeyboard } from '../shortcuts/shortcuts'
import FinishedBook from './FinishedBook.vue'
import { canUndo, hideMessage, message, undoLast } from './undo'

const SHOWN_MS = 8_000
const GAP_PX = 12

const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
const keys = [mac ? '⌘' : 'Ctrl', 'Z']

const box = ref<HTMLElement | null>(null)
const announced = ref('')
const place = ref<Record<string, string>>({})
let hovered = false
let timer: ReturnType<typeof setTimeout> | undefined
let speaking: ReturnType<typeof setTimeout> | undefined
/** Where the focus was before it came to the message. */
let returnTo: HTMLElement | null = null
let observer: MutationObserver | null = null

const parts = computed(() => {
  const at = message.target ? message.text.lastIndexOf(message.target) : -1
  if (at < 0) return { before: message.text, target: '', after: '' }
  return {
    before: message.text.slice(0, at),
    target: message.target,
    after: message.text.slice(at + message.target.length),
  }
})

function focusInside(): boolean {
  return !!box.value?.contains(document.activeElement)
}

function restart(): void {
  clearTimeout(timer)
  if (!message.text || message.busy) return
  timer = setTimeout(() => {
    if (!hovered && !focusInside()) hideMessage()
  }, SHOWN_MS)
}

function hover(on: boolean): void {
  hovered = on
  if (!on) restart()
}

/** At the bottom left of the page area, above the bar for selected files. */
function measure(): void {
  const main = document.getElementById('main-content')?.getBoundingClientRect()
  if (!main) return
  const bar = document.body.classList.contains('prks-bulk-selection-active')
    ? document.getElementById('prks-bulk-toolbar')?.getBoundingClientRect() : undefined
  const floor = Math.min(main.bottom, window.innerHeight, bar?.height ? bar.top : Infinity)
  place.value = {
    '--change-left': `${Math.max(0, main.left) + GAP_PX}px`,
    '--change-bottom': `${window.innerHeight - floor + GAP_PX}px`,
    '--change-width': `${main.width - 2 * GAP_PX}px`,
  }
}

function leave(): void {
  const back = returnTo
  returnTo = null
  if (back?.isConnected) back.focus({ preventScroll: true })
}

function onFocusIn(event: FocusEvent): void {
  const from = event.relatedTarget
  if (from instanceof HTMLElement && !box.value?.contains(from)) returnTo = from
}

function onEscape(): void {
  leave()
  hideMessage()
}

async function undo(): Promise<void> {
  const hadFocus = focusInside()
  await undoLast()
  if (!hadFocus) return
  await nextTick()
  if (!focusInside()) leave()
}

function onKey(event: KeyboardEvent): void {
  if (window.prksShortcutLetter?.(event) !== 'z' || event.shiftKey || event.altKey || !(event.ctrlKey || event.metaKey)) return
  if (event.defaultPrevented || event.isComposing || event.repeat || !pageHasKeyboard(event.target) || !canUndo()) return
  event.preventDefault()
  void undo()
}

/** The tabs take the click of a link on the document before it gets here. */
function onClick(event: MouseEvent): void {
  if (message.open && event.target instanceof Element && box.value?.querySelector('a')?.contains(event.target)) hideMessage()
}

watch(() => message.shown, () => {
  measure()
  restart()
})
watch(() => [message.shown, message.waits], () => {
  // Emptied first, so that the same sentence twice is read twice.
  announced.value = ''
  clearTimeout(speaking)
  if (message.waits || !message.text) return
  const change = message.finished ? `${t('undo.finished.heading')}. ${message.text}` : message.text
  const spoken = message.note || (message.undoable ? t('undo.hint', { change, keys: keys.join(' + ') }) : change)
  speaking = setTimeout(() => { announced.value = spoken }, 50)
})
watch(() => message.busy, restart)
// A message that goes away under the pointer sends no `pointerleave`.
watch(() => message.text, (text) => { if (!text) hovered = false })

onMounted(() => {
  document.addEventListener('keydown', onKey)
  window.addEventListener('click', onClick, true)
  window.addEventListener('resize', measure)
  observer = new MutationObserver(measure)
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey)
  window.removeEventListener('click', onClick, true)
  window.removeEventListener('resize', measure)
  observer?.disconnect()
  clearTimeout(timer)
  clearTimeout(speaking)
})
</script>

<template>
  <Teleport to="body">
    <div class="prks-sr-only" aria-live="polite" data-prks-role="change-announcement">{{ announced }}</div>
    <div
      v-if="message.text"
      ref="box"
      class="change-message"
      :class="{ 'is-finished': message.finished }"
      :style="place"
      data-prks-role="change-message"
      @pointerenter="hover(true)"
      @pointerleave="hover(false)"
      @focusin="onFocusIn"
      @focusout="restart"
      @keydown.esc.stop="onEscape"
    >
      <FinishedBook v-if="message.finished" :key="message.shown" />
      <PrksIcon v-else-if="message.undoable" name="check" size="sm" extra-class="change-message__icon" />
      <span class="change-message__text"><strong v-if="message.finished" class="change-message__heading">{{ t('undo.finished.heading') }}</strong>{{ parts.before }}<strong v-if="parts.target">{{ parts.target }}</strong>{{ parts.after }}</span>
      <button
        v-if="message.undoable"
        type="button"
        class="change-message__undo"
        data-prks-role="change-undo"
        :aria-disabled="message.busy || undefined"
        :aria-keyshortcuts="mac ? 'Meta+Z' : 'Control+Z'"
        @click="undo"
      >
        {{ t(message.busy ? 'undo.working' : 'undo.action') }}<span v-if="!message.busy" class="change-message__keys" aria-hidden="true">{{ keys.join(' + ') }}</span>
      </button>
      <a
        v-if="message.open"
        class="change-message__undo"
        data-prks-role="change-open"
        :href="message.open.href"
        :data-prks-owner-tab-id="message.open.tabId"
      >{{ message.open.label }}</a>
      <span v-if="message.note" class="change-message__note" data-prks-role="change-note">{{ message.note }}</span>
    </div>
  </Teleport>
</template>

<style scoped>
.change-message {
  position: fixed;
  left: var(--change-left);
  bottom: calc(var(--change-bottom) + env(safe-area-inset-bottom, 0px));
  z-index: calc(var(--z-overlay) + 1);
  display: flex;
  gap: var(--space-sm);
  align-items: center;
  box-sizing: border-box;
  max-width: min(560px, var(--change-width));
  padding: var(--space-xs) var(--space-xs) var(--space-xs) var(--space-md);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--nav-bg);
  color: var(--nav-text);
  font-size: var(--text-sm);
}

.change-message__icon {
  flex: none;
  color: var(--nav-focus-ring);
}

.change-message__text {
  min-height: 24px;
  box-sizing: border-box;
  max-height: calc(40dvh - 2 * var(--space-sm) - 2px);
  overflow-y: auto;
  padding-block: 4px;
  overflow-wrap: anywhere;
}

.change-message__note {
  flex: 1 0 100%;
  max-width: 100%;
  padding-block-end: 4px;
  color: var(--nav-text-secondary);
}

.change-message:has(.change-message__note) {
  flex-wrap: wrap;
  row-gap: 0;
}

.change-message:has(.change-message__note) .change-message__text {
  flex: 1;
}

.change-message:not(:has(button, a)) .change-message__text {
  padding-inline-end: var(--space-sm);
}

.change-message__undo {
  text-decoration: none;
  display: inline-flex;
  flex: none;
  gap: var(--space-sm);
  align-items: center;
  min-height: 32px;
  padding: 0 var(--space-sm);
  border: 0;
  border-inline-start: 1px solid var(--nav-border);
  background: transparent;
  color: var(--nav-focus-ring);
  font: inherit;
  font-weight: var(--weight-semibold);
  cursor: pointer;
}

.change-message__undo:hover {
  text-decoration: underline;
}

.change-message__undo:focus-visible {
  outline: 2px solid var(--nav-focus-ring);
  outline-offset: -2px;
}

.change-message__keys {
  color: var(--nav-text-tertiary);
  font-weight: var(--weight-normal);
}

.change-message.is-finished {
  --nav-focus-ring: var(--accent-text);
  --nav-text-tertiary: var(--text-secondary);
  --nav-text-secondary: var(--text-secondary);
  --nav-border: var(--border);
  max-width: min(480px, var(--change-width));
  padding: var(--space-sm) var(--space-sm) var(--space-sm) var(--space-md);
  gap: var(--space-md);
  background: var(--surface);
  color: var(--text-secondary);
}

.change-message__heading {
  display: block;
  color: var(--text-primary);
  font-size: var(--text-md);
}

@media (max-width: 500px) {
  .change-message.is-finished { gap: var(--space-sm); padding-inline-start: var(--space-sm); }
  .is-finished .finished-book { width: 84px; }
}

@media (max-width: 900px), (any-pointer: coarse) {
  .change-message__undo {
    min-height: 44px;
    padding-inline: var(--space-md);
  }

  .change-message__keys {
    display: none;
  }
}
</style>
