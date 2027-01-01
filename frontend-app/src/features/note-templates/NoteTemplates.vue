<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { newDomId } from '../../components/dom-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { useNoteDetail } from '../notes/records'
import type { NoteEditor } from '../work/note-find'
import { placeNotesPopover } from '../work/notes-popover'
import type { NoteTemplateSource } from '../work/research-note-session'
import NoteTemplateChoices from './NoteTemplateChoices.vue'
import { openNoteTemplateSettings } from './open-settings'
import { noteTemplateCreator, offersBuiltIn, templateFailure, useNoteTemplates } from './records'
import {
  builtInTemplates, fillTemplate, templateFields, templateInsert, type NoteTemplateChoice, type PdfChapter,
} from './templates'

const props = defineProps<{ source: NoteTemplateSource; editor: NoteEditor | null; freeNote?: boolean }>()

const { templates: own, failed, retry } = useNoteTemplates()
const note = props.freeNote ? useNoteDetail(() => props.source.id) : null
const chapters = shallowRef<PdfChapter[]>([])
const choices = computed<NoteTemplateChoice[]>(() => [
  ...(offersBuiltIn.value ? builtInTemplates(chapters.value, String(props.source.record().doc_type ?? ''), props.source.id) : []),
  ...own.value.map(({ id, name, body }) => ({ id, name, body, icon: 'layout-template', description: '' })),
])

let chapterTurn = 0
async function readChapters(): Promise<void> {
  if (props.freeNote) return
  const turn = ++chapterTurn
  const read = await props.source.chapters().catch(() => [])
  if (turn === chapterTurn) chapters.value = read
}

/** The PDF, and the names of its pages, can come after the note. */
const CHAPTER_EVENTS = ['prks:work-pdf-shown', 'prks:work-pdf-page-labels']
const place = ref<HTMLElement | null>(null)
let workspace: HTMLElement | null | undefined
onMounted(() => {
  workspace = place.value?.closest<HTMLElement>('.work-workspace')
  for (const name of CHAPTER_EVENTS) workspace?.addEventListener(name, readChapters)
  void readChapters()
})
onBeforeUnmount(() => {
  for (const name of CHAPTER_EVENTS) workspace?.removeEventListener(name, readChapters)
})

/** The list stands inside the editor, under the first line, while the note has no text. */
const start = document.createElement('div')
start.contentEditable = 'false'
start.setAttribute('data-prks-edit', '')
const empty = ref(false)
let widget: { clear(): void; changed(): void } | null = null

function showStart(on: boolean): void {
  if (on === !!widget) return
  widget?.clear()
  widget = on && props.editor ? props.editor.codemirror.addLineWidget(0, start) : null
}
function followText(): void {
  empty.value = props.editor?.codemirror.getValue() === ''
  showStart(empty.value && choices.value.length > 0)
}
watch(() => props.editor, (editor, _before, stopped) => {
  if (!editor) return
  editor.codemirror.on('change', followText)
  followText()
  stopped(() => {
    editor.codemirror.off('change', followText)
    showStart(false)
  })
}, { immediate: true })
watch(choices, async () => {
  followText()
  await nextTick()
  widget?.changed()
})

function insert(choice: NoteTemplateChoice): void {
  const { editor, source } = props
  if (!editor || !source.mayWrite(editor)) return
  menu.value?.hidePopover()
  const cm = editor.codemirror
  const record = source.record()
  const text = fillTemplate(choice.body, templateFields(record, note?.title.value || String(record.title ?? '')))
  const change = templateInsert(cm.getValue().split('\n'), cm.getCursor(), text)
  if (editor.isPreviewActive()) editor.togglePreview()
  cm.replaceRange(change.text, change.from, change.to)
  cm.setCursor(cm.posFromIndex(cm.indexFromPos(change.from) + change.writeAt))
  cm.focus()
}

const menu = ref<HTMLElement | null>(null)
const nameId = newDomId()
const naming = ref(false)
const name = ref('')
const busy = ref(false)
const error = shallowRef<LiveText>(NO_TEXT)
const saved = ref('')
const { create, startOver } = noteTemplateCreator()

async function toggled(event: ToggleEvent): Promise<void> {
  if (!(await placeNotesPopover(event, menu.value, '.prks-notes-template'))) return
  naming.value = false
  error.value = NO_TEXT
  saved.value = ''
  void readChapters()
  menu.value?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
}

async function startNaming(): Promise<void> {
  naming.value = true
  startOver()
  saved.value = ''
  await nextTick()
  document.getElementById(nameId)?.focus()
}

async function save(): Promise<void> {
  const body = props.editor?.codemirror.getValue() ?? ''
  if (busy.value || !name.value.trim() || !body.trim()) return
  busy.value = true
  error.value = NO_TEXT
  try {
    saved.value = (await create({ name: name.value.trim(), body })).name
    naming.value = false
    name.value = ''
    await nextTick()
    menu.value?.querySelector<HTMLElement>('.note-templates-menu__row:last-child button')?.focus()
  } catch (failure) {
    error.value = templateFailure(failure)
  } finally {
    busy.value = false
  }
}

function manage(): void {
  menu.value?.hidePopover()
  void openNoteTemplateSettings()
}
</script>

<template>
  <span ref="place" hidden></span>
  <Teleport :to="start">
    <div v-if="empty" class="note-templates-start" data-notes-start>
      <p>{{ t('work.notes.templates.start') }}</p>
      <NoteTemplateChoices :choices="choices" @pick="insert" />
      <PrksButton variant="ghost" size="sm" icon="settings" @click="manage">{{ t('work.notes.templates.manage') }}</PrksButton>
    </div>
  </Teleport>
  <div
    ref="menu"
    class="note-templates-menu"
    popover="auto"
    role="group"
    :aria-label="t('work.notes.templates.title')"
    data-notes-templates
    data-prks-edit
    @toggle="toggled"
  >
    <NoteTemplateChoices v-if="choices.length" :choices="choices" @pick="insert" />
    <p v-else class="meta-row">{{ t('work.notes.templates.none') }}</p>
    <div v-if="failed" class="note-templates-menu__row">
      <PrksInlineMessage tone="error">{{ t('work.notes.templates.loadFailed') }}</PrksInlineMessage>
      <PrksButton size="sm" icon="refresh-cw" @click="retry()">{{ t('common.action.retry') }}</PrksButton>
    </div>
    <form v-if="naming" @submit.prevent="save">
      <PrksField :for-id="nameId" :label="t('work.notes.templates.name')" :error="error()">
        <input :id="nameId" v-model="name" :readonly="busy" class="prks-input" type="text" maxlength="80" autocomplete="off">
      </PrksField>
      <PrksButton type="submit" variant="primary" size="sm" :busy="busy" :disabled="!name.trim()">{{ t('common.action.save') }}</PrksButton>
    </form>
    <PrksInlineMessage v-if="saved" status>{{ t('work.notes.templates.saved', { name: saved }) }}</PrksInlineMessage>
    <div class="note-templates-menu__row">
      <PrksButton v-if="!naming && !empty" variant="ghost" size="sm" icon="plus" @click="startNaming">{{ t('work.notes.templates.save') }}</PrksButton>
      <PrksButton variant="ghost" size="sm" icon="settings" @click="manage">{{ t('work.notes.templates.manage') }}</PrksButton>
    </div>
  </div>
</template>

<style scoped>
.note-templates-start {
  max-width: 30rem;
  padding: var(--space-sm) 0;
  font-family: var(--font-family);
  font-size: var(--text-sm);
  line-height: var(--line-normal);
  white-space: normal;
}
.note-templates-start > p { margin: 0 0 var(--space-sm); color: var(--text-secondary); }
.note-templates-start > .prks-btn { margin-top: var(--space-xs); }
.note-templates-menu {
  box-sizing: border-box;
  position: fixed;
  inset: auto;
  width: min(22rem, calc(100vw - 16px));
  margin: 0;
  padding: var(--space-md);
  overflow-y: auto;
  background: var(--surface);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 0;
}
.note-templates-menu > * + * { margin-top: var(--space-md); }
.note-templates-menu form { display: grid; gap: var(--space-sm); justify-items: start; }
.note-templates-menu form > .prks-field { width: 100%; }
.note-templates-menu__row { display: flex; flex-wrap: wrap; gap: var(--space-xs); }
</style>
