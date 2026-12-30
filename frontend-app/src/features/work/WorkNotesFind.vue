<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { formatters, t } from '../../i18n'
import { noteFinder, noteHeadings, noteWordCount, type NoteEditor } from './note-find'

const props = defineProps<{
  editor: NoteEditor
  /** `outline` shows the headings only. `text` came from the editor and goes back to it. */
  start: 'field' | 'outline' | 'text'
  browseFirst: boolean
  /** Texts to find at once: the first one that the note holds. */
  texts?: readonly string[]
}>()
const emit = defineEmits<{ close: [] }>()
const cm = props.editor.codemirror
const original = cm.getScrollInfo()
const preview = props.editor.isPreviewActive()
const root = ref<HTMLElement>()
const field = ref<HTMLInputElement>()
const selected = props.start === 'text' ? cm.getSelection() : ''
const index = ref(0)
// The change listener closes this view on any edit, so both paths can
// navigate the same immutable snapshot without rereading on keystrokes.
const draft = shallowRef(cm.getValue())
const headings = computed(() => noteHeadings(draft.value, cm))
const finder = computed(() => noteFinder(draft.value))
const texts = props.texts ?? []
const query = ref((texts.find((text) => finder.value(text, false).length) ?? texts[0] ?? (selected.includes('\n') ? '' : selected)).slice(0, 512))
// The role can change while Find is open. CSS hides `data-prks-edit` from a Reader.
const readOnly = () => window.prksLibraryReadOnly?.() === true
const replacing = ref(false)
const replacement = ref('')
const anySpelling = ref(false)
const replaced = ref(0)
const current = computed(() => {
  const caretLine = cm.getCursor().line
  return headings.value.filter(row => row.line <= caretLine).at(-1)
})
const words = computed(() => {
  const all = t('work.notes.words', { count: noteWordCount(draft.value) })
  const from = current.value
  if (!from) return all
  const lines = draft.value.split('\n')
  const next = headings.value.find(row => row.line > from.line && row.level <= from.level)
  const section = noteWordCount(lines.slice(from.line + 1, next?.line).join('\n'))
  return `${all} · ${t('work.notes.sectionWords', { count: section })}`
})
const outline = ref<HTMLElement>()
const outlineOnly = props.start === 'outline'
const browsing = computed(() => outlineOnly || (!query.value && headings.value.length > 0 && !replacing.value))
const matches = computed(() => finder.value(query.value, replacing.value && !anySpelling.value))
const count = computed(() => matches.value.length)
const position = computed(() => {
  const found = count.value ? t('work.notes.findPosition', { index: index.value + 1, count: count.value })
    : query.value && !replaced.value ? t('common.noResults') : ''
  return [replaced.value && t('work.notes.replaced', { count: replaced.value }), found].filter(Boolean).join(' · ')
})
let marker: { clear(): void } | undefined
let changed = false
let own = false
let destination: ReturnType<typeof cm.posFromIndex> | undefined
let pane: HTMLElement | null = null

function center(): boolean {
  if (!marker || changed || !count.value) return false
  const pos = cm.posFromIndex(matches.value[index.value].from)
  const box = cm.charCoords(pos, 'local')
  cm.scrollTo(null, (box.top + box.bottom - cm.getScrollInfo().clientHeight) / 2)
  return true
}

function showMatch() {
  marker?.clear()
  marker = undefined
  if (!count.value) {
    cm.scrollTo(original.left, original.top)
    return
  }
  const { from, to } = matches.value[index.value]
  marker = cm.markText(cm.posFromIndex(from), cm.posFromIndex(to), { className: 'notes-find-hit' })
  center()
}

watch(browsing, () => cm.refresh(), { flush: 'post' })
watch([query, replacing, anySpelling], () => {
  index.value = 0
  replaced.value = 0
  showMatch()
}, { flush: 'post' })

const replaceField = ref<HTMLInputElement>()

async function toggleReplace() {
  if (readOnly() || outlineOnly) return
  replacing.value = !replacing.value
  await nextTick()
  const next = replacing.value && query.value ? replaceField.value : field.value
  next?.focus({ preventScroll: true })
}

function change(places: typeof matches.value) {
  if (changed || !places.length || readOnly()) return false
  own = true
  // One edit from the first place to the last: each edit makes the page read and save the whole note.
  const text = draft.value
  const start = places[0].from
  const end = places[places.length - 1].to
  const parts = places.map(({ to }, at) => replacement.value + text.slice(to, places[at + 1]?.from ?? end))
  cm.replaceRange(parts.join(''), cm.posFromIndex(start), cm.posFromIndex(end))
  own = false
  draft.value = cm.getValue()
  return true
}

function replaceOne() {
  if (!count.value) return
  const place = matches.value[index.value]
  if (!change([place])) return
  const next = matches.value.findIndex(match => match.from >= place.from + replacement.value.length)
  index.value = Math.max(0, next)
  replaced.value = 0
  showMatch()
}

function replaceAll() {
  const places = matches.value
  if (!change(places)) return
  index.value = 0
  showMatch()
  replaced.value = places.length
}

defineExpose({ center, toggleReplace })

function step(direction: number) {
  if (!count.value) return
  replaced.value = 0
  index.value = (index.value + count.value + direction) % count.value
  showMatch()
}

function goToMatch() {
  if (!count.value) return
  jump(cm.posFromIndex(matches.value[index.value].to))
}

function jump(position: ReturnType<typeof cm.posFromIndex>) {
  if (changed) return
  destination = position
  emit('close')
}

let place = -1

/** From the preview the reader stays in the preview. */
function goToHeading(row: typeof headings.value[number]) {
  if (preview && outlineOnly) {
    place = headings.value.indexOf(row)
    emit('close')
  } else jump({ line: row.line, ch: 0 })
}

function headingInPreview(): HTMLElement | undefined {
  // The text of a footnote stands at the end, wherever the note has it.
  const shown = Array.from(pane?.querySelectorAll<HTMLElement>('.editor-preview-active :is(h1, h2, h3, h4, h5, h6)') ?? [])
    .filter(heading => !heading.closest('.note-footnotes'))
  if (shown.length === headings.value.length) return shown[place]
  // The preview also shows underlined headings, which the list leaves out. Count what the note shows up to this one.
  const above = draft.value.split('\n').slice(0, headings.value[place].line + 1).join('\n')
  const count = props.editor.options?.previewRender?.(above).split('<ol class="note-footnotes"')[0].match(/<h[1-6][\s>]/g)?.length ?? 0
  return shown[count - 1]
}

// Scroll only the outline. scrollIntoView would also move the Work or page.
watch(outline, list => {
  const row = list?.querySelector<HTMLElement>('[aria-current]')
  if (!list || !row) return
  const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top
  if (top + row.offsetHeight > list.clientHeight) {
    list.scrollTop = top - Math.max(0, (list.clientHeight - row.offsetHeight) / 2)
  }
}, { flush: 'post' })

function moveInOutline(event: KeyboardEvent) {
  if (!outline.value || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
  const rows = Array.from(outline.value.querySelectorAll('button'))
  const active = rows.indexOf(event.target as HTMLButtonElement)
  const next = active + (event.key === 'ArrowDown' ? 1 : -1)
  event.preventDefault()
  if (next < 0) field.value?.focus()
  else rows[Math.min(next, rows.length - 1)]?.focus()
}

function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
  } else if (browsing.value) {
    moveInOutline(event)
  } else if (event.key === 'Enter' && event.target === replaceField.value) {
    event.preventDefault()
    replaceOne()
  } else if (event.key === 'Enter' && event.target === field.value) {
    event.preventDefault()
    step(event.shiftKey ? -1 : 1)
  }
}

// A typed edit or a replacement from sync invalidates every cached offset.
function invalidate() {
  if (own) return
  changed = true
  emit('close')
}

onMounted(() => {
  pane = root.value?.closest<HTMLElement>('.work-notes-pane') ?? null
  // Focus in the field would open the keyboard of a phone over the match.
  const noKeyboard = texts.length > 0 && window.matchMedia('(pointer: coarse)').matches
  if (preview) props.editor.togglePreview()
  cm.on('change', invalidate)
  cm.refresh()
  const initial = (props.browseFirst || outlineOnly) && browsing.value
    ? (outlineOnly && (outline.value?.querySelector<HTMLElement>('[aria-current]') ?? outline.value?.querySelector('button'))) || outline.value
    : noKeyboard ? root.value : field.value
  ;(initial ?? root.value)?.focus({ preventScroll: true })
  if (query.value) {
    if (!noKeyboard) field.value?.select()
    showMatch()
  }
})

onBeforeUnmount(() => {
  cm.off('change', invalidate)
  marker?.clear()
  marker = undefined
  const wrapper = pane?.querySelector('.CodeMirror')
  const restoreFocus = root.value?.contains(document.activeElement)
  void nextTick(() => {
    if (!pane?.isConnected || !wrapper || !pane.contains(wrapper)) return
    cm.refresh()
    if (changed) return
    if (destination) {
      cm.focus()
      cm.setCursor(destination)
      cm.scrollIntoView(destination, 16)
      return
    }
    if (preview) props.editor.togglePreview()
    if (place >= 0) {
      // EasyMDE shows its preview after a timer of the same length, so this one runs next.
      setTimeout(() => {
        const heading = headingInPreview()
        if (!heading) return
        heading.scrollIntoView({ block: 'start' })
        heading.tabIndex = -1
        heading.focus({ preventScroll: true })
      }, 1)
      return
    }
    if (props.start === 'text' && !preview && restoreFocus) cm.focus()
    cm.scrollTo(original.left, original.top)
    if (props.start === 'text' && !preview) return
    if (restoreFocus) pane.querySelector<HTMLElement>(outlineOnly
      ? '.prks-notes-outline:not([data-closed] *), .prks-notes-more' : '[data-notes-find-open]')?.focus({ preventScroll: true })
  })
})
</script>

<template>
  <div ref="root" data-notes-find tabindex="-1" :class="{ browsing }" role="search"
    :aria-label="outlineOnly ? t('work.notes.headings') : t('work.notes.find')" @keydown="keydown">
    <div v-if="!outlineOnly" class="notes-find__row">
      <input ref="field" v-model="query" type="search" maxlength="512" class="prks-input" autocomplete="off" data-notes-find-query
        :aria-label="t('work.notes.find')" :placeholder="t('work.notes.findPlaceholder')" enterkeyhint="next">
      <div class="notes-find__tools">
        <span role="status" aria-atomic="true" :class="{ 'prks-sr-only': browsing }">{{ position }}</span>
        <template v-if="!browsing">
          <PrksIconButton v-if="!readOnly()" data-prks-edit variant="ghost" :label="t('work.notes.replaceToggle')" :title="t('work.notes.replaceToggle')"
            :aria-expanded="replacing" data-replace-toggle @click="toggleReplace">
            <PrksIcon name="replace" size="nav" />
          </PrksIconButton>
          <PrksIconButton variant="ghost" :label="t('work.notes.previousMatch')" :title="t('work.notes.previousMatch')"
            :disabled="count < 2" data-previous @mousedown.prevent @click="step(-1)">
            <PrksIcon name="arrow-up" size="nav" />
          </PrksIconButton>
          <PrksIconButton variant="ghost" :label="t('work.notes.nextMatch')" :title="t('work.notes.nextMatch')"
            :disabled="count < 2" data-next @mousedown.prevent @click="step(1)">
            <PrksIcon name="arrow-down" size="nav" />
          </PrksIconButton>
          <PrksIconButton :label="t('work.notes.goToMatch')" :title="t('work.notes.goToMatch')"
            :disabled="!count" data-go-to-match @mousedown.prevent @click="goToMatch">
            <PrksIcon name="corner-down-left" size="nav" />
          </PrksIconButton>
        </template>
      </div>
    </div>
    <template v-if="replacing">
      <div class="notes-find__row" data-prks-edit>
        <input ref="replaceField" v-model="replacement" type="text" class="prks-input" autocomplete="off" data-notes-replace
          :aria-label="t('work.notes.replaceWith')" :placeholder="t('work.notes.replaceWith')" enterkeyhint="go">
        <div class="notes-find__tools">
          <PrksButton size="sm" :disabled="!count" data-replace-one @mousedown.prevent @click="replaceOne">{{ t('work.notes.replace') }}</PrksButton>
          <PrksButton size="sm" :disabled="!count" data-replace-all @mousedown.prevent @click="replaceAll">{{ t('work.notes.replaceAll') }}</PrksButton>
        </div>
      </div>
      <label class="notes-find__spelling" data-prks-edit><input v-model="anySpelling" type="checkbox"> {{ t('work.notes.anySpelling') }}</label>
    </template>
    <template v-if="browsing">
      <p class="meta-row notes-find__words">{{ words }}</p>
      <p v-if="!headings.length" class="meta-row notes-find__words">{{ t('work.notes.noHeadings') }}</p>
      <template v-else>
        <div ref="outline" tabindex="-1" data-note-outline role="group" :aria-label="t('work.notes.headings')">
          <PrksButton v-for="row in headings" :key="row.line" variant="ghost"
            :aria-current="current === row ? 'location' : undefined"
            :style="{ '--level': Math.min(row.level - 1, 3) }"
            :class="{ primary: row.level === 1 }" @click="goToHeading(row)">
            <span>{{ row.title }}</span>
            <small>{{ t('work.notes.line', { number: formatters().number(row.line + 1) }) }}</small>
          </PrksButton>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
[data-notes-find] {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  padding: var(--space-xs);
  border-bottom: 1px solid var(--border);
}
.notes-find__row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
  align-items: center;
}
.notes-find__row > input {
  flex: 1 1 10rem;
  min-width: 0;
}
.notes-find__tools {
  display: flex;
  flex: none;
  align-items: center;
  margin-inline-start: auto;
}
.notes-find__spelling {
  display: flex;
  gap: var(--space-xs);
  align-items: center;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.notes-find__words {
  margin: 0;
  padding: 0 var(--space-sm);
}
[role="status"] {
  margin-inline: var(--space-sm) var(--space-xs);
  text-align: center;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
[data-notes-find].browsing {
  flex: 1;
  min-height: 0;
  padding-bottom: 0;
}
[data-note-outline] {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
[data-note-outline] button {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  width: 100%;
  height: auto;
  min-height: var(--control-height-md);
  padding: var(--space-sm);
  padding-inline-start: calc(var(--space-sm) + var(--level) * var(--space-md));
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
  border-bottom: 1px solid var(--border);
  font-weight: 400;
}
[data-note-outline] .primary { font-weight: 600; }
[data-note-outline] small {
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
[data-note-outline] [aria-current] {
  color: var(--text-primary);
  background: var(--surface-selected);
  font-weight: var(--weight-semibold);
}
[data-note-outline]:focus-visible, button:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .notes-find__row > input { min-height: 44px; font-size: max(1rem, 16px); }
  .notes-find__spelling { min-height: 44px; }
  [data-note-outline] button { min-height: 44px; }
  .notes-find__tools button { min-width: 44px; height: 44px; }
}
</style>
