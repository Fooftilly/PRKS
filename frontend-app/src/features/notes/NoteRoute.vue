<script setup lang="ts">
import { computed, onMounted, ref, toRef, watch, type ShallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t, type PlainMessageKey } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import { useCopyFeedback } from '../copy-feedback'
import { lockNotes } from '../library-role/notes-reading'
import { readOnly } from '../library-role/role'
import NoteMentionsSection from '../note-mentions/NoteMentionsSection.vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import { noteHref, takeFreshNote, type NoteIntents } from './intents'
import { useNoteLinks, type PaneEditor } from './links'
import NotesSideList from './NotesSideList.vue'
import { useNoteDetail } from './records'
import { useNoteTitle } from './title'
import { noteName } from './view'

const props = defineProps<{
  noteId: string
  owner: object
  editor: ShallowRef<PaneEditor | null>
  /** False when the route found no Note to open. */
  found: boolean
  readFailed: boolean
  intents: NoteIntents
}>()

const { note, title, text } = useNoteDetail(toRef(props, 'noteId'))
const { shown, error, type, finish } = useNoteTitle(note, title)
const { actionBusy, withBusy } = usePendingAction()
const connected = useConnected(() => undefined)
const gone = computed(() => props.found && note.value === null)
watch([gone, props.editor], ([now]) => { if (props.editor.value) lockNotes(props.owner, now) }, { immediate: true })
const { copyText, result: copied } = useCopyFeedback()
const name = computed(() => noteName({ title: shown.value, text: text.value }))

watch(name, (now, before) => {
  if (props.found && note.value && now !== before) window.prksRetitleRecordRoute?.(noteHref(props.noteId), now, false)
})

const field = ref<HTMLInputElement | null>(null)
const textEl = ref<HTMLElement | null>(null)
onMounted(() => {
  if (takeFreshNote(props.noteId)) field.value?.focus()
})

/** Enter goes on in the text. */
function onEnter(event: KeyboardEvent): void {
  if (event.isComposing) return
  event.preventDefault()
  finish()
  if (props.editor.value) props.editor.value.codemirror.focus()
  else textEl.value?.querySelector('textarea')?.focus() // It gives the focus to the editor that opens in it.
}

const KINDS = [
  ['works', 'notes.detail.files'],
  ['people', 'notes.detail.people'],
  ['concepts', 'notes.detail.concepts'],
  ['arguments', 'notes.detail.arguments'],
  ['notes', 'notes.detail.notes'],
] as const satisfies readonly (readonly [string, PlainMessageKey])[]
const { links, read: readLinks } = useNoteLinks(props.owner, props.editor)
const mentioned = computed(() => KINDS
  .map(([kind, label]) => ({ kind, label, rows: links.value.filter((link) => link.type === kind) }))
  .filter(({ rows }) => rows.length))
const mentionedId = newDomId()

function remove(): void {
  void withBusy('delete', () => props.intents.remove(props.noteId, name.value))
}
</script>

<template>
  <PrksPageState
    v-if="!found"
    :kind="!readFailed ? 'missing' : connected ? 'failed' : 'unsaved'"
    :reason="t(!readFailed ? 'notes.detail.notFound' : connected ? 'notes.detail.loadFailed' : 'notes.detail.unavailable')"
    :page="t('routes.noteDetail.title')"
    record="note"
    :list="{ label: t('notes.index.title'), href: '#/notes' }"
  />
  <div v-else class="note-page" data-prks-note-page @prks-note-names="readLinks">
    <NotesSideList class="note-page__list" :note-id="noteId" />
    <div class="note-page__note">
      <h1 class="prks-sr-only">{{ name }}</h1>
      <div class="note-head">
        <input
          ref="field"
          class="prks-input note-title"
          :value="shown"
          :aria-label="t('notes.detail.title')"
          :placeholder="t('notes.untitled')"
          :readonly="readOnly || gone"
          maxlength="240"
          autocomplete="off"
          data-prks-role="note-title"
          @input="type(($event.target as HTMLInputElement).value)"
          @keydown.enter="onEnter"
          @blur="finish"
        >
        <PrksButton
          v-if="!gone"
          icon="trash-2"
          :compact-label="t('notes.detail.delete')"
          data-prks-edit
          data-prks-role="note-delete"
          :busy="actionBusy('delete')"
          @click="remove"
        />
      </div>
      <PrksInlineMessage v-if="gone" tone="error" status>
        {{ t('notes.detail.gone') }}
        <PrksButton v-if="editor.value" size="sm" @click="copyText('note', editor.value.value())">
          {{ copied ? t(copied.ok ? 'common.status.copied' : 'common.status.copyFailed') : t('libraryRole.notes.copy') }}
        </PrksButton>
      </PrksInlineMessage>
      <PrksInlineMessage v-if="error" tone="error" status>{{ t('notes.detail.titleFailed', { reason: error }) }}</PrksInlineMessage>
      <!-- The mark hides the tools that write. -->
      <div ref="textEl" :data-prks-read-only="gone ? '' : undefined" class="document-view document-view--work note-text">
        <div class="work-main-column">
          <div class="work-workspace work-workspace--note">
            <div data-prks-role="work-research-notes-anchor"></div>
          </div>
        </div>
      </div>
      <div class="research-entity">
        <section v-if="mentioned.length" class="research-entity__section" :aria-labelledby="mentionedId" data-prks-note-links>
          <PrksResearchSectionHead :title="t('notes.detail.links')" :heading-id="mentionedId" />
          <dl class="note-links">
            <div v-for="group in mentioned" :key="group.kind">
              <dt>{{ t(group.label) }}</dt>
              <dd>
                <a v-for="link in group.rows" :key="link.href" :href="link.href">{{ link.name }}</a>
              </dd>
            </div>
          </dl>
        </section>
        <ProjectReferencesSection target-type="note" :target-id="noteId" />
        <NoteMentionsSection type="note" :id="noteId" :name="name" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.note-page { container: note-page / inline-size; display: flex; gap: var(--space-lg); align-items: flex-start; }
@container note-page (max-width: 55rem) {
  .note-page__list { display: none; }
}
.note-page__note { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: var(--space-md); }
.note-page__list { flex: 0 0 17rem; position: sticky; top: 0; max-height: calc(100dvh - 9rem); }
.note-head { display: flex; align-items: stretch; gap: var(--space-sm); }
.note-title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
}
/* The text stands in the page, so it has a height of its own. */
.note-page .note-text { flex: none; height: max(18rem, 62svh); }
.note-page .note-text :deep(.work-notes-pane) { flex: 1 1 auto; max-height: none; }
.note-page .note-text :deep(.work-workspace .work-notes-pane-header > .work-notes-pane-header-actions > .work-editor-status) { grid-area: 1 / 2; justify-self: end; padding: 0; }
.note-links { margin: var(--space-sm) 0 0; display: grid; gap: var(--space-sm); }
.note-links > div { display: flex; gap: var(--space-sm); }
.note-links > div { align-items: baseline; }
.note-links dt { flex: 0 0 6rem; color: var(--text-secondary); font-size: var(--text-sm); }
.note-links dd { margin: 0; min-width: 0; display: flex; flex-wrap: wrap; gap: var(--space-xs) var(--space-md); }
.note-links a { overflow-wrap: anywhere; }
</style>
