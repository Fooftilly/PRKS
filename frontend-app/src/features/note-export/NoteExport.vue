<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { newDomId } from '../../components/dom-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import type { IncompleteCitation } from '../citations/export'
import { CITATION_STYLES, effectiveCitationStyle, importedStyles, loadImportedStyles } from '../citations/styles'
import { placeNotesPopover } from '../work/notes-popover'
import { checkNote, DOCUMENT_FORMATS, saveNote, type CheckedNote, type DocumentFormat } from './save'
import { NotesUnavailable } from '../notes/records'
import { partsOf, type DocumentSource } from './source'

const props = withDefaults(defineProps<{
  source: (signal: AbortSignal) => DocumentSource | null | Promise<DocumentSource>
  /** The button that opens the panel, and the part of the page that has it. */
  button?: string
  within?: string
}>(), { button: '.prks-notes-export', within: '.work-notes-pane' })

const id = newDomId()
const menu = ref<HTMLElement | null>(null)
const format = ref<DocumentFormat>('docx')
/** The style that the user chose here; '' follows the file. */
const chosen = ref('')
const bibliography = ref(true)
const checked = shallowRef<CheckedNote | null>(null)
const busy = ref<'' | 'check' | 'save'>('')
const error = shallowRef<LiveText>(NO_TEXT)
const done = shallowRef<LiveText>(NO_TEXT)
let running: AbortController | null = null

const styles = computed(() => [...CITATION_STYLES, ...importedStyles.value])
const style = computed({
  get: () => effectiveCitationStyle(chosen.value || checked.value?.source.style),
  set: (value: string) => { chosen.value = value },
})
const cited = computed(() => checked.value?.references.items.size ?? 0)
const incomplete = computed(() => checked.value?.references.incomplete ?? [])
const counted = computed(() => checked.value?.references.countedPages ?? [])

const label = (value: DocumentFormat) => ({
  docx: t('work.notes.export.docx'), odt: t('work.notes.export.odt'), md: t('work.notes.export.md'),
})[value]
const hint = (value: DocumentFormat) => ({
  docx: t('work.notes.export.docxHint'), odt: t('work.notes.export.odtHint'), md: t('work.notes.export.mdHint'),
})[value]
const missingLabel = (field: IncompleteCitation['missing'][number]) => ({
  author: t('work.notes.export.author'), year: t('work.notes.export.year'), title: t('work.notes.export.titleField'),
})[field]
const titled = (title: string) => title || t('work.notes.export.untitled')

function stop(): void {
  running?.abort()
  running = null
  busy.value = ''
}

async function run(kind: 'check' | 'save', work: (signal: AbortSignal) => Promise<void>): Promise<void> {
  stop()
  const own = running = new AbortController()
  busy.value = kind
  error.value = NO_TEXT
  done.value = NO_TEXT
  try {
    await work(own.signal)
  } catch (failure) {
    if (own.signal.aborted) return
    // A request without an answer fails with a TypeError.
    error.value = failure instanceof PrksApiError || failure instanceof TypeError || failure instanceof NotesUnavailable
      ? requestFailureText(failure, () => t('work.notes.export.offline')) : () => t('work.notes.export.failed')
  } finally {
    if (running === own) stop()
  }
}

async function read(signal: AbortSignal): Promise<CheckedNote | null> {
  const source = await props.source(signal)
  signal.throwIfAborted()
  if (!source || !partsOf(source).some(({ text }) => text.trim())) {
    checked.value = null
    error.value = () => t('work.notes.export.empty')
    return null
  }
  const found = await checkNote(source, signal)
  signal.throwIfAborted()
  return checked.value = found
}

const check = () => run('check', async (signal) => { await read(signal) })

const save = () => run('save', async (signal) => {
  // The note can have changed since the panel opened.
  const note = await read(signal)
  if (!note) return
  const lost = await saveNote(note, { format: format.value, style: style.value, bibliography: bibliography.value }, signal)
  done.value = lost ? () => t('work.notes.export.lostPictures', { count: lost }) : () => t('work.notes.export.saved')
})

async function toggled(event: ToggleEvent): Promise<void> {
  if (event.newState !== 'open') {
    stop()
    return
  }
  checked.value = null
  loadImportedStyles().catch(() => { /* The styles of PRKS are still there. */ })
  void check()
  if (await placeNotesPopover(event, menu.value, props.button, props.within)) {
    menu.value?.querySelector<HTMLElement>('input:checked')?.focus({ preventScroll: true })
  }
}

// The panel grows with what it tells, also upwards when it stands above its button.
watch([checked, error, done], () => {
  if (menu.value?.matches(':popover-open')) void placeNotesPopover({ newState: 'open' } as ToggleEvent, menu.value, props.button, props.within)
}, { flush: 'post' })

onBeforeUnmount(stop)
</script>

<template>
  <div
    ref="menu"
    class="note-export"
    popover="auto"
    role="group"
    :aria-label="t('work.notes.export.title')"
    data-notes-export
    @toggle="toggled"
  >
    <h3 class="note-export__title">{{ t('work.notes.export.title') }}</h3>
    <form @submit.prevent="save">
      <fieldset class="note-export__formats">
        <legend class="prks-sr-only">{{ t('work.notes.export.format') }}</legend>
        <label v-for="one in DOCUMENT_FORMATS" :key="one" class="note-export__format">
          <input v-model="format" type="radio" :name="`${id}-format`" :value="one" :aria-describedby="`${id}-${one}`">
          <span>
            <span class="note-export__name">{{ label(one) }}</span>
            <span :id="`${id}-${one}`" class="meta-row">{{ hint(one) }}</span>
          </span>
        </label>
      </fieldset>
      <template v-if="cited">
        <PrksField :for-id="`${id}-style`" :label="t('work.notes.export.style')">
          <select :id="`${id}-style`" v-model="style" class="prks-input">
            <option v-for="one in styles" :key="one.id" :value="one.id">{{ one.label }}</option>
          </select>
        </PrksField>
        <label class="note-export__check">
          <input v-model="bibliography" type="checkbox">
          <span>{{ t('work.notes.export.listCited', { count: cited }) }}</span>
        </label>
      </template>
      <div v-if="incomplete.length">
        <PrksInlineMessage tone="warning">{{ t('work.notes.export.incomplete') }}</PrksInlineMessage>
        <ul class="note-export__files">
          <li v-for="file in incomplete" :key="file.id">
            {{ t('work.notes.export.gap', { title: titled(file.title), missing: file.missing.map(missingLabel).join(', ') }) }}
          </li>
        </ul>
      </div>
      <div v-if="counted.length">
        <PrksInlineMessage>{{ t('work.notes.export.countedPages') }}</PrksInlineMessage>
        <ul class="note-export__files">
          <li v-for="(title, at) in counted" :key="at">{{ titled(title) }}</li>
        </ul>
      </div>
      <PrksInlineMessage v-if="busy === 'check'" status>{{ t('work.notes.export.checking') }}</PrksInlineMessage>
      <PrksInlineMessage v-if="error()" tone="error" status>{{ error() }}</PrksInlineMessage>
      <PrksInlineMessage v-if="done()" status>{{ done() }}</PrksInlineMessage>
      <div class="note-export__actions">
        <PrksButton @click="menu?.hidePopover()">{{ t('common.action.cancel') }}</PrksButton>
        <PrksButton type="submit" variant="primary" :busy="busy === 'save'" :disabled="busy === 'check'">{{ t('common.action.save') }}</PrksButton>
      </div>
    </form>
  </div>
</template>

<style scoped>
.note-export {
  box-sizing: border-box;
  position: fixed;
  inset: auto;
  width: min(24rem, calc(100vw - 16px));
  margin: 0;
  padding: var(--space-md);
  overflow-y: auto;
  background: var(--surface);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 0;
}
.note-export__title { margin: 0 0 var(--space-md); font-size: var(--text-md); font-weight: var(--weight-semibold); }
.note-export form { display: grid; gap: var(--space-md); }
.note-export__formats { display: grid; gap: var(--space-xs); min-width: 0; margin: 0; padding: 0; border: 0; }
.note-export__format, .note-export__check { display: flex; align-items: flex-start; gap: var(--space-sm); cursor: pointer; }
.note-export__format { padding: var(--space-sm); border: 1px solid var(--border); }
.note-export__format:has(:checked) { background: var(--surface-selected); border-color: var(--border-strong); }
.note-export__format:has(:focus-visible) { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.note-export__format input:focus-visible { outline: none; }
.note-export__format > span > span { display: block; }
.note-export__name { font-weight: var(--weight-medium); }
.note-export__check { align-items: center; min-height: var(--control-height-md); }
.note-export__files { margin: var(--space-xs) 0 0; padding-inline-start: calc(2 * var(--space-md)); overflow-wrap: anywhere; }
.note-export__actions {
  position: sticky;
  bottom: calc(-1 * var(--space-md));
  display: flex;
  justify-content: flex-end;
  gap: var(--space-xs);
  padding: var(--space-sm) 0;
  background: var(--surface);
}
</style>
