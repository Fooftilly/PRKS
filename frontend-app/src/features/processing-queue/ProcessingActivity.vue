<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksDisclosureButton from '../../components/PrksDisclosureButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { formatters, t } from '../../i18n'
import { alikeOfAdded, forgetAlike } from '../alike/added'
import LargeUploadRow from '../add-source/LargeUploadRow.vue'
import { largeUploads } from '../add-source/large-uploads'
import type { ProcessingQueueState } from './queue'

const props = defineProps<{ state: ProcessingQueueState }>()
const emit = defineEmits<{
  choose: [id: string]
  merge: [source: string, target: { id: string; title: string }, event: MouseEvent]
}>()
const queuedId = useId()
const importedId = useId()
const expanded = ref<'queued' | 'imported' | null>(null)
const loaded = computed(() => new Set(props.state.items.map(item => item.id)))
const imported = computed(() => new Set(props.state.imported.map(done => done.itemId)))
const queued = computed(() => props.state.uploads.filter(note =>
  note.batch === props.state.uploadBatch && note.itemId && loaded.value.has(note.itemId)))
/** A large file tells its own progress, also when another page sends it. */
const sending = computed(() => {
  const large = largeUploads.map(({ file }) => file.name)
  return props.state.uploads.filter(note => note.state === 'sending' && !large.includes(note.filename))
})
const failed = computed(() => props.state.uploads.filter(note => note.state === 'failed'))
const errors = computed(() => props.state.items.filter(item => props.state.errors[item.id]))
/** Uploads that have the bytes of another file, while one of the two waits. */
const duplicates = computed(() => props.state.uploads.flatMap(note => {
  if (!note.itemId || !note.duplicates) return []
  if (imported.value.has(note.itemId)) {
    const items = note.duplicates.items.filter(item => loaded.value.has(item.id))
    return items.length
      ? [{ id: note.itemId, name: note.filename, matches: { items, works: [], more_items: false, more_works: false } }] : []
  }
  if (!loaded.value.has(note.itemId) && !props.state.nextCursor) return []
  return [{ id: note.itemId, name: note.filename, matches: note.duplicates }]
}))
/** Imported although the Library has a file like it. */
const likeOthers = computed(() => props.state.imported.flatMap((done) => {
  const works = alikeOfAdded(done.workId)
  return works.length ? [{ ...done, works, same: works.every(work => work.match === 'file') }] : []
}))
const attention = computed(() => failed.value.length + errors.value.length + duplicates.value.length + likeOthers.value.length)
const newestImports = computed(() => [...props.state.imported].reverse())
// One mounted status summarizes the activity. Lists created with their rows,
// and each progress tick, would be missed or announced too often.
const summary = computed(() => formatters().list([
  sending.value.length || largeUploads.length ? t('common.status.uploading') : '',
  queued.value.length ? t('processing.queue.queuedFiles', { count: queued.value.length }) : '',
  attention.value ? t('processing.queue.needsAttention', { count: attention.value }) : '',
  newestImports.value.length === 1 ? t('processing.queue.imported', { work: newestImports.value[0]!.title }) : '',
  newestImports.value.length > 1
    ? t('processing.queue.importedLatest', { count: newestImports.value.length, work: newestImports.value[0]!.title }) : '',
].filter(Boolean), 'unit'))
const groupUploads = computed(() => queued.value.length > 1)
/** Beside waiting files the list tells each import at its place; the links of this visit wait behind their count. */
const groupImports = computed(() => props.state.imported.length > (props.state.items.length ? 0 : 3))
const importedList = ref<HTMLElement | null>(null)

defineExpose({
  attention,
  /** Moves focus to the link of the newest imported Work, which also scrolls it into view. */
  focusImported: () => importedList.value?.querySelector('a')?.focus(),
})

watch(() => props.state.uploadBatch, () => {
  if (expanded.value === 'queued') expanded.value = null
})
watch(groupUploads, grouped => {
  if (!grouped && expanded.value === 'queued') expanded.value = null
})

function review(id: string): void {
  expanded.value = null
  emit('choose', id)
}

const root = ref<HTMLElement | null>(null)
/** The button goes with its row, so the list takes the focus. */
function dismiss(workId: string): void {
  forgetAlike(workId)
  root.value?.focus()
}

function toggle(group: 'imported' | 'queued'): void {
  expanded.value = expanded.value === group ? null : group
}
</script>

<template>
  <div ref="root" class="processing-activity" tabindex="-1">
    <p class="prks-sr-only" role="status" data-processing-activity-status>{{ summary }}</p>
    <div data-processing-uploads>
      <ul v-if="largeUploads.length">
        <li v-for="upload in largeUploads" :key="upload.key" data-processing-upload-state="sending"><LargeUploadRow :upload="upload" /></li>
      </ul>
      <ul v-if="sending.length">
        <li v-for="(note, index) in sending" :key="index" data-processing-upload-state="sending" class="activity-line">
          <strong>{{ note.filename }}</strong>
          <progress
            max="100" :value="note.percent" :aria-label="t('processing.queue.uploadingFile', { file: note.filename })"
            data-processing-upload-progress
          >{{ note.percent }}%</progress>
          {{ note.percent }}%
        </li>
      </ul>
      <div v-if="attention" class="activity-attention">
        <strong v-if="attention > 2">{{ t('processing.queue.needsAttention', { count: attention }) }}</strong>
        <ul>
          <li v-for="(note, index) in failed" :key="index" class="activity-error" data-processing-upload-state="failed">
            <strong>{{ note.filename }}</strong> · {{ note.message() }}
          </li>
          <li v-for="item in errors" :key="item.id" class="activity-error">
            <PrksButton variant="ghost" icon="arrow-right" :data-activity-error="item.id" @click="review(item.id)">
              {{ item.original_filename }}
            </PrksButton>
            {{ state.errors[item.id]?.() }}
          </li>
          <li v-for="(row, index) in duplicates" :key="row.id + ':' + index" class="activity-duplicate" data-processing-upload-state="done">
            <PrksButton v-if="loaded.has(row.id)" variant="ghost" icon="copy" @click="review(row.id)">
              {{ row.name }}
            </PrksButton>
            <strong v-else>{{ row.name }}</strong>
            <div class="activity-line">
              {{ t('processing.queue.sameFileAs') }}
              <template v-for="work in row.matches.works" :key="work.id">
                <a :href="`#/works/${encodeURIComponent(work.id)}`">{{ work.title || t('processing.queue.aWork') }}</a>
              </template>
              <template v-for="other in row.matches.items" :key="other.id">
                <PrksButton v-if="loaded.has(other.id)" variant="ghost" @click="review(other.id)">{{ other.original_filename }}</PrksButton>
                <span v-else>{{ other.original_filename }}</span>
              </template>
              <span v-if="row.matches.more_items || row.matches.more_works">{{ t('processing.queue.andMore') }}</span>
            </div>
          </li>
          <li v-for="done in likeOthers" :key="done.itemId" class="activity-duplicate" :data-processing-alike="done.workId">
            <strong>{{ done.title }}</strong>
            <div class="activity-line">
              {{ t(done.same ? 'processing.queue.sameFileAs' : 'processing.queue.likeOthers') }}
              <template v-for="work in done.works" :key="work.id">
                <a :href="`#/works/${encodeURIComponent(work.id)}`">{{ work.title || t('processing.queue.aWork') }}</a>
                <PrksButton
                  data-prks-edit size="sm" :aria-label="t('processing.queue.mergeInto', { work: work.title || t('processing.queue.thisWork') })"
                  :data-processing-merge-into="work.id" @click="emit('merge', done.workId, work, $event)"
                >{{ t('processing.queue.mergeIntoButton') }}</PrksButton>
              </template>
              <PrksButton
                size="sm" variant="ghost" icon="x" :compact-label="t('alike.dismiss')"
                data-alike-dismiss @click="dismiss(done.workId)"
              />
            </div>
          </li>
        </ul>
      </div>
      <div v-if="groupUploads || groupImports" class="activity-line activity-controls">
        <PrksDisclosureButton
          v-if="groupUploads" :expanded="expanded === 'queued'" :controls="queuedId"
          data-activity-queued @click="toggle('queued')"
        >
          <PrksIcon :name="expanded === 'queued' ? 'chevronUp' : 'chevronDown'" size="nav" />
          {{ t('processing.queue.queuedFiles', { count: queued.length }) }}
        </PrksDisclosureButton>
        <PrksDisclosureButton
          v-if="groupImports" :expanded="expanded === 'imported'" :controls="importedId"
          data-activity-imported @click="toggle('imported')"
        >
          <PrksIcon :name="expanded === 'imported' ? 'chevronUp' : 'chevronDown'" size="nav" />
          {{ t('processing.queue.importedFiles', { count: state.imported.length }) }}
        </PrksDisclosureButton>
      </div>
      <ul :id="queuedId" v-if="groupUploads || (queued.length && !queued[0]?.duplicates)" v-show="!groupUploads || expanded === 'queued'" class="activity-results">
        <li v-for="(note, index) in queued" :key="index" data-processing-upload-state="done">
          <PrksButton
            variant="ghost" :data-activity-file="note.itemId" :aria-label="t('processing.queue.reviewFile', { file: note.filename })"
            @click="review(note.itemId!)"
          >
            <span>
              {{ note.filename }}
              <small :class="{ 'prks-sr-only': groupUploads && !note.alreadyQueued }">{{ note.message() }}</small>
            </span>
            <PrksIcon name="chevronRight" size="nav" />
          </PrksButton>
        </li>
      </ul>
    </div>
    <ul
      v-if="state.imported.length" :id="importedId" ref="importedList" class="activity-results" data-processing-imported
    >
      <li
        v-for="(done, index) in newestImports" v-show="!groupImports || expanded === 'imported' || (index === 0 && !state.items.length)"
        :key="done.itemId"
      >
        <a :href="`#/works/${encodeURIComponent(done.workId)}`">
          <PrksIcon name="check" size="nav" />
          <span>{{ t('processing.queue.imported', { work: done.title }) }}</span>
          <PrksIcon name="arrowRight" size="nav" />
        </a>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.processing-activity {
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.processing-activity ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
.activity-line {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  flex-wrap: wrap;
}
.activity-line progress { max-width: 100%; }
.activity-controls :deep(.prks-btn) { padding-inline: var(--space-sm); }
.activity-attention, .activity-controls { margin-block: var(--space-xs); }
.activity-attention ul, .activity-results {
  overflow: auto;
  max-height: min(40dvh, 18rem);
}
.activity-attention li { padding-inline: var(--space-sm); }
.activity-error { background: var(--danger-soft); color: var(--text-danger); padding-block: var(--space-xs); }
.activity-duplicate { background: var(--warning-soft); color: var(--text-warning); }
.activity-duplicate > strong { display: block; padding-block: var(--space-sm); }
.processing-activity li + li { border-top: 1px solid var(--border); }
.processing-activity a,
.processing-activity :deep(.prks-btn) {
  max-width: 100%;
  min-height: var(--control-height-md);
  height: auto;
  white-space: normal;
  text-align: start;
  overflow-wrap: anywhere;
  outline-offset: -2px;
}
.processing-activity a {
  display: inline-flex;
  align-items: center;
  color: var(--accent-text);
}
.activity-results a {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: var(--space-sm);
  padding: var(--space-xs) var(--space-sm);
}
.activity-results :deep(.prks-btn) {
  display: grid;
  width: 100%;
  justify-content: stretch;
  grid-template-columns: minmax(0, 1fr) auto;
  padding: var(--space-xs) var(--space-sm);
  gap: 0 var(--space-sm);
}
.activity-results :deep(.prks-btn small) { display: block; font-size: var(--text-sm); color: var(--text-secondary); }
@media (max-width: 900px), (any-pointer: coarse) {
  .processing-activity a, .processing-activity :deep(.prks-btn) { min-height: 44px; }
}
</style>
