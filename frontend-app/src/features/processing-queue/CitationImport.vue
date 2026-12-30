<script setup lang="ts">
import { joinFacts } from '../../i18n/bidi'
import { t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, ref, useId, watch } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { nameFilterKey, textsMatch } from '../name-filter'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { PrksApiError, serverExplanation } from '../../api/http'
import { requestFailureText } from '../../api/failure-text'
import { newRequestId } from '../../api/request-id'
import ProcessingFolderPicker from './ProcessingFolderPicker.vue'
import { newTagCount, peopleLine, tagLine } from './import-choices'
import type { ProcessingQueueOption } from './queue'
import {
  importFormat,
  importWorks,
  previewImport,
  type ImportChoices,
  type ImportConflict,
  type ImportEntry,
  type ImportFormat,
  type ImportPreview,
  type ImportResult,
} from '../../api/works-import'

/**
 * A BibTeX or RIS file read as new Works with no PDF. Choosing a file only
 * previews it; the chosen entries are created by Import, all or none.
 */
const props = defineProps<{ folders: ProcessingQueueOption[]; recentFolder?: string }>()
const emit = defineEmits<{ filed: [folder: ImportResult['folder']] }>()

/** An import from a reference manager often has hundreds of keywords that nobody chose. */
const MOST_NEW_TAGS = 30
/** A longer list of new files starts closed. */
const SHOWN_FILES = 5

interface Loaded {
  filename: string
  format: ImportFormat
  text: string
  preview: ImportPreview
}

const picker = ref<HTMLInputElement | null>(null)
const loaded = ref<Loaded | null>(null)
const chosen = ref<Set<number>>(new Set())
const busy = ref<'' | 'reading' | 'importing'>('')
const error = ref<string | LiveText>('')
const errorText = computed(() => (typeof error.value === 'function' ? error.value() : error.value))
const created = ref<{ folder: ImportResult['folder']; files: { workId: string; title: string }[] } | null>(null)
/** Where the files go: a folder, the name of a new one, or neither for Uncategorized. */
const folderId = ref('')
const newFolder = ref('')
const asTags = ref(false)
const linked = ref(false)
/** Entries any import from this review refused as duplicates; they stay unchosen until a file is read again. */
const conflicts = ref<Map<number, ImportConflict>>(new Map())
/** An import PRKS did not answer. Retried with its key, it creates nothing twice, so the file and choice stay fixed until Discard. */
const unconfirmed = ref<{ key: string; numbers: number[]; choices: ImportChoices } | null>(null)
const fixed = computed(() => busy.value !== '' || unconfirmed.value !== null)

const open = computed(() => (loaded.value?.preview.entries ?? []).filter(entry => !blocked(entry)))
const hasTags = computed(() => open.value.some(entry => entry.tags.length))
const hasPeople = computed(() => open.value.some(entry => entry.authors.some(author => author.standing !== 'new')))
const newTags = computed(() => newTagCount(open.value))

function chooseFolder(id: string): void {
  folderId.value = id
  newFolder.value = ''
}

function nameFolder(title: string): void {
  folderId.value = ''
  newFolder.value = title
}

function notImported(entry: ImportEntry): string {
  return entry.skipped.filter(field => !asTags.value || !entry.keyword_fields.includes(field)).join(', ')
}

function gets(entry: ImportEntry): string {
  return joinFacts([asTags.value ? tagLine(entry) : '', linked.value ? peopleLine(entry) : ''])
}

const summary = computed(() => {
  const file = loaded.value
  if (!file) return ''
  const count = file.preview.entries.length
  const failed = file.preview.errors.length
  return failed
    ? t('processing.citation.summaryFailed', { file: file.filename, count, failed })
    : t('processing.citation.summary', { file: file.filename, count })
})

const searchId = useId()
const search = ref('')
const query = computed(() => {
  const text = search.value.trim()
  return text ? nameFilterKey(text) : ''
})
const entryKeys = computed(() => new Map((loaded.value?.preview.entries ?? []).map(entry => [entry.number, [
  entry.fields.title, entry.key, entry.entry_type, entry.fields.author_text,
  entry.fields.year, entry.fields.published_date, entry.fields.journal, entry.fields.publisher,
  entry.fields.doi, entry.fields.isbn,
].filter((value): value is string => !!value).map(nameFilterKey)])))
const onlyNew = ref(false)
const results = computed(() => {
  // A refused entry stays in view with its reason.
  const entries = (loaded.value?.preview.entries ?? [])
    .filter(entry => !onlyNew.value || standing(entry) === 'fresh' || conflicts.value.has(entry.number))
  if (!query.value) return entries
  return entries.filter(entry => textsMatch(entryKeys.value.get(entry.number) ?? [], query.value))
})
const importable = computed(() => results.value.filter(entry => !blocked(entry)))
const fresh = computed(() => importable.value.filter(entry => standing(entry) === 'fresh'))
const freshChosen = computed(() => fresh.value.filter(entry => chosen.value.has(entry.number)).length)
const selectedHere = computed(() => importable.value.filter(entry => chosen.value.has(entry.number)).length)
const hiddenCount = computed(() => chosen.value.size - selectedHere.value)
const hiddenText = computed(() => hiddenCount.value ? t('processing.citation.hidden', { count: hiddenCount.value }) : '')

const counts = computed(() => {
  const total: Record<Standing, number> = { known: 0, probable: 0, repeated: 0, fresh: 0 }
  for (const entry of loaded.value?.preview.entries ?? []) total[standing(entry)] += 1
  return total
})
const hasOld = computed(() => counts.value.known + counts.value.probable + counts.value.repeated > 0)
const countsText = computed(() => {
  if (!hasOld.value) return ''
  return counts.value.repeated
    ? t('processing.citation.countsRepeated', counts.value)
    : t('processing.citation.counts', counts.value)
})
const withUnknownCodes = computed(() => (loaded.value?.preview.entries ?? []).filter(entry => entry.unknown_codes.length).length)

const entriesList = ref<HTMLElement | null>(null)
watch([query, onlyNew], () => {
  if (entriesList.value) entriesList.value.scrollTop = 0
})

function dismissKeyboard(): void {
  document.getElementById(searchId)?.blur()
}

// The button goes away once nothing is chosen outside the matches.
function chooseOnlyMatches(): void {
  chosen.value = new Set(importable.value
    .filter(entry => standing(entry) === 'fresh' || chosen.value.has(entry.number))
    .map(entry => entry.number))
  document.getElementById(searchId)?.focus()
}

function blocked(entry: ImportEntry): boolean {
  return entry.duplicate != null || entry.duplicate_of_entry != null || conflicts.value.has(entry.number)
}

type Standing = 'known' | 'probable' | 'repeated' | 'fresh'

/** Whether an entry is new, for the counts and for the choice the review starts with. */
function standing(entry: ImportEntry): Standing {
  const conflict = conflicts.value.get(entry.number)
  if (entry.duplicate || conflict?.workId) return 'known'
  if (entry.duplicate_of_entry != null || entry.probable_of_entry != null || conflict) return 'repeated'
  return entry.probable ? 'probable' : 'fresh'
}

/**
 * Whether PRKS answered an import with a refusal of its own. Any other failure (no
 * answer, a server error, an answer it cannot read) may follow a commit.
 */
function refused(caught: unknown): caught is PrksApiError {
  return caught instanceof PrksApiError && caught.status >= 400 && caught.status < 500
}

/** Adds the refused duplicates to those the review marks and takes them out of the choice. */
function markConflicts(found: ImportConflict[]): void {
  conflicts.value = new Map([...conflicts.value, ...found.map((one): [number, ImportConflict] => [one.number, one])])
  chosen.value = new Set([...chosen.value].filter((number) => !conflicts.value.has(number)))
}

/** The file as text, or null when it is not UTF-8: a lenient read would turn é in a Windows-1252 file into U+FFFD. */
async function readUtf8(file: File): Promise<string | null> {
  const bytes = await file.arrayBuffer()
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (caught) {
    if (caught instanceof TypeError) return null
    throw caught
  }
}

function pick(): void {
  picker.value?.click()
}

async function picked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  busy.value = 'reading'
  error.value = ''
  created.value = null
  close()
  try {
    const text = await readUtf8(file)
    if (text === null) {
      error.value = () => t('processing.citation.notUtf8', { file: file.name })
      return
    }
    const format = importFormat(file.name)
    const preview = await previewImport(format, text)
    loaded.value = { filename: file.name, format, text, preview }
    asTags.value = hasTags.value && newTags.value <= MOST_NEW_TAGS
    linked.value = hasPeople.value
    chosen.value = new Set(preview.entries.filter((entry) => standing(entry) === 'fresh').map((entry) => entry.number))
    if (!preview.entries.length && !preview.errors.length) error.value = () => t('processing.citation.noEntries', { file: file.name })
  } catch (caught) {
    error.value = requestFailureText(caught, () => t('processing.citation.needsConnection'))
  } finally {
    busy.value = ''
  }
}

function toggle(number: number, on: boolean): void {
  const next = new Set(chosen.value)
  if (on) next.add(number)
  else next.delete(number)
  chosen.value = next
}

function chooseAll(on: boolean): void {
  // Entries not shown keep their choice.
  const next = new Set(chosen.value)
  for (const entry of fresh.value) {
    if (on) next.add(entry.number)
    else next.delete(entry.number)
  }
  chosen.value = next
}

async function runImport(): Promise<void> {
  const file = loaded.value
  if (!file || !chosen.value.size) return
  const attempt = unconfirmed.value ?? { key: newRequestId(), numbers: [...chosen.value].sort((a, b) => a - b), choices: {
    folder_id: folderId.value, new_folder: newFolder.value, keywords_as_tags: asTags.value, link_authors: linked.value,
  } }
  busy.value = 'importing'
  error.value = ''
  try {
    const result = await importWorks(file.format, file.text, attempt.numbers, attempt.choices, attempt.key)
    const titles = new Map(file.preview.entries.map((entry) => [entry.number, entry.fields.title]))
    created.value = {
      folder: result.folder,
      files: result.created.map((one) => ({ workId: one.work_id, title: titles.get(one.number) ?? '' })),
    }
    emit('filed', result.folder)
    close()
  } catch (caught) {
    const explained = serverExplanation(caught)
    // A retry refused without a PRKS explanation may have been stopped before PRKS looked up its key.
    if (refused(caught) && (explained || attempt !== unconfirmed.value)) {
      // A refused retry proves the first request failed only when the refusal came after the key lookup.
      if (attempt !== unconfirmed.value || caught.code === 'IMPORT_DUPLICATE' || caught.code === 'IMPORT_FOLDER') unconfirmed.value = null
      error.value = explained || (() => t('processing.citation.refused'))
      if (caught.code === 'IMPORT_DUPLICATE' && Array.isArray(caught.detail)) {
        markConflicts(caught.detail as ImportConflict[])
      }
    } else {
      unconfirmed.value = attempt
      error.value = () => t('processing.citation.unconfirmed')
    }
  } finally {
    busy.value = ''
    // Every import sent may have changed Folders, Works and Recently added, even one that failed.
    ;(globalThis as { prksMarkProcessingImportChanged?: () => void }).prksMarkProcessingImportChanged?.()
  }
}

function close(): void {
  search.value = ''
  onlyNew.value = false
  loaded.value = null
  chosen.value = new Set()
  conflicts.value = new Map()
  unconfirmed.value = null
  chooseFolder('')
}

function failureText(failure: ImportPreview['errors'][number]): string {
  const { message } = failure
  const line = String(failure.line)
  if (failure.number == null) return t('processing.citation.failureLine', { line, message })
  const number = String(failure.number)
  if (failure.key) return t('processing.citation.failureEntryKey', { number, key: failure.key, line, message })
  return t('processing.citation.failureEntry', { number, line, message })
}

function byline(entry: ImportEntry): string {
  const fields = entry.fields
  return joinFacts([fields.author_text, fields.year || fields.published_date, fields.journal || fields.publisher])
}
</script>

<template>
  <section class="prks-citation-import" aria-labelledby="prks-citation-import-heading" data-citation-import>
    <div class="prks-citation-import__head">
      <h2 id="prks-citation-import-heading" class="prks-citation-import__title">{{ t('processing.citation.title') }}</h2>
      <PrksButton
        variant="secondary"
        :busy="busy === 'reading'"
        :busy-label="t('processing.citation.reading')"
        :disabled="busy === 'importing' || unconfirmed !== null"
        icon="file-input"
        data-citation-import-choose
        @click="pick"
      >{{ t('processing.citation.choose', { bib: '.bib', ris: '.ris' }) }}</PrksButton>
      <input
        ref="picker"
        class="hidden"
        type="file"
        accept=".bib,.bibtex,.ris,text/plain,application/x-bibtex,application/x-research-info-systems"
        data-citation-import-picker
        :aria-label="t('processing.citation.pickerLabel')"
        @change="picked"
      >
    </div>
    <p v-if="loaded" class="meta-row">{{ t('processing.citation.help') }}</p>
    <PrksInlineMessage v-if="errorText" tone="error" status data-citation-import-error>{{ errorText }}</PrksInlineMessage>
    <div v-if="created" class="prks-citation-import__created" data-citation-import-created>
      <I18nText tag="p" class="meta-row" role="status" keypath="processing.citation.added">
        <template #files>{{ t('processing.citation.files', { count: created.files.length }) }}</template>
        <template #folder><a :href="`#/folders/${encodeURIComponent(created.folder.id)}`" data-citation-import-folder>{{ created.folder.title }}</a></template>
      </I18nText>
      <details :open="created.files.length <= SHOWN_FILES">
        <summary>{{ t('processing.citation.theseFiles') }}</summary>
        <ul>
          <li v-for="work in created.files" :key="work.workId">
            <a :href="`#/works/${encodeURIComponent(work.workId)}`">{{ work.title || t('processing.citation.aWork') }}</a>
          </li>
        </ul>
      </details>
    </div>
    <div
      v-if="loaded"
      class="prks-citation-import__review"
      role="group"
      :aria-label="t('processing.citation.entriesIn', { file: loaded.filename })"
      data-citation-import-review
    >
      <p class="meta-row" data-citation-import-summary>{{ summary }}</p>
      <p v-if="countsText" class="meta-row" data-citation-import-counts>{{ countsText }}</p>
      <p v-if="withUnknownCodes" class="meta-row" data-citation-import-unknown>
        {{ t('processing.citation.withUnknownCodes', { count: withUnknownCodes }) }}
      </p>
      <ul v-if="loaded.preview.errors.length" class="prks-citation-import__errors" data-citation-import-failures>
        <li v-for="failure in loaded.preview.errors" :key="`${failure.number}-${failure.line}`" class="meta-row meta-row--error">
          {{ failureText(failure) }}
        </li>
      </ul>
      <div v-if="open.length" class="citation-choices">
        <ProcessingFolderPicker
          id="prks-citation-import-folder" :folders="props.folders" :value="folderId" :recent="props.recentFolder" :title="newFolder"
          :label="t('processing.citation.addTo')" :none="t('createForms.newFile.uncategorized')" creatable :disabled="fixed"
          data-citation-import-target @choose="chooseFolder" @create="nameFolder"
        />
        <label v-if="hasTags" class="prks-citation-import__all">
          <input v-model="asTags" type="checkbox" :disabled="fixed" data-citation-import-tags>
          <span>{{ t('processing.citation.keywordsAsTags') }}
            <span v-if="newTags" class="meta-row">{{ t('processing.citation.newTags', { count: newTags }) }}</span></span>
        </label>
        <label v-if="hasPeople" class="prks-citation-import__all">
          <input v-model="linked" type="checkbox" :disabled="fixed" data-citation-import-people>
          {{ t('processing.citation.linkAuthors') }}
        </label>
      </div>
      <div v-if="loaded.preview.entries.length >= 3" class="citation-find">
        <PrksNameFilter
          v-model="search"
          :input-id="searchId"
          :label="t('processing.citation.find')"
          :placeholder="t('processing.citation.find')"
          @submit="dismissKeyboard"
        />
        <div v-if="query" class="citation-find__scope">
          <PrksScopeLine :shown="results.length" :total="loaded.preview.entries.length" :filter="true" />
          <p v-if="!results.length" class="meta-row">{{ t('common.noResults') }}</p>
          <PrksButton
            v-if="hiddenCount && (fresh.length || selectedHere)"
            size="sm" variant="secondary"
            data-citation-only
            :disabled="fixed"
            @click="chooseOnlyMatches"
          >{{ t('processing.citation.only') }}</PrksButton>
        </div>
      </div>
      <label v-if="onlyNew || (hasOld && counts.fresh)" class="prks-citation-import__all">
        <input v-model="onlyNew" type="checkbox" data-citation-import-only-new>
        {{ t('processing.citation.onlyNew') }}
      </label>
      <label v-if="fresh.length > 1" class="prks-citation-import__all">
        <input
          type="checkbox"
          :checked="freshChosen === fresh.length"
          :indeterminate="freshChosen > 0 && freshChosen < fresh.length"
          :disabled="fixed"
          data-citation-import-all
          @change="chooseAll(($event.target as HTMLInputElement).checked)"
        >
        {{ query ? t('processing.citation.shown') : t('processing.citation.chooseAll') }}
      </label>
      <ul ref="entriesList" class="prks-citation-import__entries">
        <li
          v-for="entry in results"
          :key="entry.number"
          class="prks-citation-import__entry"
          :data-citation-import-entry="entry.number"
        >
          <label class="prks-citation-import__choice">
            <input
              type="checkbox"
              :checked="chosen.has(entry.number)"
              :disabled="blocked(entry) || fixed"
              @change="toggle(entry.number, ($event.target as HTMLInputElement).checked)"
            >
            <span>
              <span class="prks-citation-import__name">{{ entry.fields.title }}</span>
              <span class="meta-row">{{ joinFacts([entry.key, entry.entry_type, byline(entry)]) }}</span>
            </span>
          </label>
          <I18nText v-if="entry.duplicate" class="meta-row" data-citation-import-duplicate keypath="processing.citation.duplicate">
            <template #identifier>{{ entry.duplicate.identifier.toUpperCase() }}</template>
            <template #work><a :href="`#/works/${encodeURIComponent(entry.duplicate.work_id)}`">{{ entry.duplicate.title || t('processing.citation.aWork') }}</a></template>
          </I18nText>
          <span v-else-if="entry.duplicate_of_entry != null" class="meta-row" data-citation-import-duplicate>
            {{ t('processing.citation.sameAsEntry', { number: String(entry.duplicate_of_entry) }) }}
          </span>
          <I18nText v-else-if="conflicts.get(entry.number)?.workId" class="meta-row" data-citation-import-duplicate keypath="processing.citation.nowInLibrary">
            <template #work><a :href="`#/works/${encodeURIComponent(conflicts.get(entry.number)?.workId ?? '')}`">{{ t('processing.citation.sameIdentifierWork') }}</a></template>
          </I18nText>
          <span v-else-if="conflicts.get(entry.number)?.entry != null" class="meta-row" data-citation-import-duplicate>
            {{ t('processing.citation.sameAsEntry', { number: String(conflicts.get(entry.number)?.entry ?? '') }) }}
          </span>
          <I18nText v-else-if="entry.probable" class="meta-row" data-citation-import-duplicate keypath="processing.citation.probable">
            <template #work><a :href="`#/works/${encodeURIComponent(entry.probable.work_id)}`">{{ entry.probable.title || t('processing.citation.aWork') }}</a></template>
          </I18nText>
          <span v-else-if="entry.probable_of_entry != null" class="meta-row" data-citation-import-duplicate>
            {{ t('processing.citation.probablySameAsEntry', { number: String(entry.probable_of_entry) }) }}
          </span>
          <span v-if="entry.unknown_codes.length" class="meta-row" data-citation-import-codes>
            {{ t('processing.citation.unknownCodes', { codes: entry.unknown_codes.join(', ') }) }}
          </span>
          <span v-if="!blocked(entry) && gets(entry)" class="meta-row" data-citation-import-gets>{{ gets(entry) }}</span>
          <span v-if="notImported(entry)" class="meta-row prks-citation-import__skipped">
            {{ t('processing.citation.notImported', { fields: notImported(entry) }) }}
          </span>
        </li>
      </ul>
      <div class="prks-form-actions form-actions prks-citation-import__actions">
        <span class="meta-row" :class="{ 'citation-find__hidden': hiddenText }" role="status">{{ hiddenText }}</span>
        <PrksButton
          variant="primary"
          icon="check"
          :disabled="!chosen.size || busy === 'reading'"
          :busy="busy === 'importing'"
          :busy-label="t('processing.citation.importing')"
          data-citation-import-run
          @click="runImport"
        >
          <template v-if="unconfirmed">{{ t('processing.citation.retry') }}</template>
          <template v-else>{{ t('processing.citation.import', { count: chosen.size }) }}</template>
        </PrksButton>
        <PrksButton :disabled="busy === 'importing'" data-citation-import-discard @click="close">{{ t('processing.citation.discard') }}</PrksButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
.citation-find {
  margin-block: var(--space-sm);
}

.citation-find__scope {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-xs) var(--space-sm);
  margin-top: var(--space-sm);
}

.citation-find__hidden {
  flex-basis: 100%;
  margin: 0;
}

.citation-find :deep(.prks-name-filter) {
  width: min(100%, 28rem);
  min-width: 0;
}

@media (max-width: 900px), (any-pointer: coarse) {
  .citation-find :deep(input) {
    min-height: 44px;
    font-size: max(16px, var(--text-md));
  }
  .citation-find :deep(button) {
    min-height: 44px;
    min-width: 44px;
  }
}

.prks-citation-import {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-sm) var(--space-md);
  align-items: center;
  margin-bottom: var(--space-md);
}
.prks-citation-import > .meta-row { flex: 1 1 18rem; margin: 0; }
.prks-citation-import > :not(.prks-citation-import__head, .meta-row) { flex-basis: 100%; }

.prks-citation-import__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-sm);
}

.prks-citation-import__title {
  margin: 0;
  font-size: var(--text-md);
}

.prks-citation-import__review {
  min-width: 0;
  overflow-wrap: anywhere;
}

.prks-citation-import__review > .meta-row {
  margin: 0;
}

.prks-citation-import__review > .meta-row:first-child {
  font-weight: 600;
}

.prks-citation-import__all,
.prks-citation-import__choice {
  display: flex;
  gap: var(--space-sm);
  align-items: center;
  min-height: 44px;
  cursor: pointer;
  font-size: var(--text-md);
}

.prks-citation-import__all {
  display: inline-flex;
  max-width: 100%;
  margin-inline-end: var(--space-lg);
}

.prks-citation-import__entry:has(input:enabled):hover {
  background: var(--surface-muted);
}

.prks-citation-import__choice:has(input:disabled) {
  cursor: default;
}

.prks-citation-import__review input[type="checkbox"] {
  flex: none;
  width: 1rem;
  height: 1rem;
  margin: 0;
  accent-color: var(--accent);
  scroll-margin-block: var(--space-xs);
}

.prks-citation-import__actions {
  margin: 0;
  padding-block: var(--space-sm);
  background: var(--surface);
  border-top: 1px solid var(--border);
}

.prks-citation-import__actions :deep(.prks-btn) {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  min-height: 44px;
  height: auto;
}

.citation-choices {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  margin-block: var(--space-sm);
}

.citation-choices .meta-row { display: inline; margin: 0; }

.citation-choices :deep(.folder-picker) {
  flex: 0 1 26rem;
  min-width: 0;
  margin-inline-end: var(--space-lg);
}

@media (min-width: 901px) {
  .citation-choices :deep(.prks-field) {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    column-gap: var(--space-sm);
  }
  .citation-choices :deep(.prks-field__label) { margin: 0; }
}

.prks-citation-import__created .meta-row { margin: 0; }

.prks-citation-import__created summary {
  min-height: 44px;
  align-content: center;
  cursor: pointer;
}

.prks-citation-import__created ul {
  max-height: clamp(10rem, 46dvh, 34rem);
  overflow-y: auto;
  padding-inline-start: var(--space-lg);
  margin: 0;
  overflow-wrap: anywhere;
}

.prks-citation-import__errors,
.prks-citation-import__entries {
  list-style: none;
  margin: 0 0 var(--space-sm);
  padding: 0;
}

.prks-citation-import__entries {
  max-height: clamp(10rem, 46dvh, 34rem);
  overflow-y: auto;
  scroll-padding-block: var(--space-xs);
  margin-bottom: 0;
  padding-inline: var(--space-xs);
}

.prks-citation-import__entry {
  display: grid;
  gap: 0.125rem;
  padding: var(--space-xs) 0;
  border-top: 1px solid var(--border);
}

.prks-citation-import__entry .meta-row {
  display: block;
  margin: 0;
}

.prks-citation-import__entry > .meta-row {
  margin-inline-start: calc(1rem + var(--space-sm));
  overflow-wrap: anywhere;
}

.prks-citation-import__name {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.prks-citation-import__skipped {
  color: var(--text-tertiary);
}
</style>
