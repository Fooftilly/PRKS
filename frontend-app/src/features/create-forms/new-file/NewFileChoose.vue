<script setup lang="ts">
/** The first step of New File: one place for every kind of source. PRKS finds out what it is. */
import { ref, shallowRef } from 'vue'
import PrksButton from '../../../components/PrksButton.vue'
import PrksIcon from '../../../components/PrksIcon.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import type { Identifier } from '../../../domain/identifiers'
import { SOURCES } from '../../../domain/generated/sources'
import type { SourceAddress } from '../../../domain/sources'
import { t, type LiveText } from '../../../i18n'
import I18nText from '../../../i18n/I18nText'
import { siteVideo } from '../../../domain/player-sites'
import { readTypedSource } from '../../add-source/address'
import { asKnown, fileKind } from '../../add-source/file-kind'
import { picturesOf } from '../../pictures/add'
import { isPictureType } from '../../pictures/formats'
import { refusal } from '../../add-source/refusal'
import { playerSites, readPlayerSites } from '../../player-sites/sites'
import { useNewFileState } from './state'

const emit = defineEmits<{
  /** A PDF, a recording or an e-book. */
  file: [file: File]
  /** One or more pictures, in the order of their names. */
  pictures: [files: File[]]
  /** Several files: they go to Files for Processing. */
  files: [files: File[]]
  video: [url: string]
  /** An item of an outside source. */
  source: [url: string, item: SourceAddress]
  /** Pages at a library, by the address of a IIIF manifest. */
  library: [url: string]
  identifier: [identifier: Identifier]
  /** An entry without a file. */
  entry: [url: string]
  paper: []
}>()

const state = useNewFileState()
const zone = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)
const field = ref<HTMLInputElement | null>(null)
const typed = ref('')
const dragging = ref(false)
const wrong = shallowRef<LiveText | null>(null)
/** An address that PRKS can only keep as a link. */
const link = shallowRef<{ url: string; host: string } | null>(null)
/** A slow check of an earlier file never answers for a later one. */
let picks = 0

const KINDS = [
  { icon: 'file-text', label: 'addSource.kind.pdf' },
  { icon: 'book-open', label: 'addSource.kind.ebook' },
  { icon: 'scroll-text', label: 'addSource.kind.text' },
  { icon: 'image', label: 'addSource.kind.pictures' },
  { icon: 'music', label: 'addSource.kind.sound' },
  { icon: 'play', label: 'addSource.kind.video' },
  { icon: 'scroll', label: 'addSource.kind.library' },
  { icon: 'scan-barcode', label: 'addSource.kind.identifier' },
] as const

function forget(): void {
  state.errors.file = ''
  wrong.value = null
  link.value = null
}

function onInput(): void {
  picks += 1
  forget()
  typed.value = field.value?.value ?? ''
}

function look(): void {
  picks += 1
  forget()
  const source = readTypedSource(typed.value)
  if (!source) {
    wrong.value = () => typed.value.trim() ? t('addSource.notRead') : t('addSource.missing')
    field.value?.focus()
  } else if (source.kind === 'identifier') emit('identifier', source.identifier)
  else if (source.kind === 'video') emit('video', source.url)
  else if (source.kind === 'source') emit('source', source.url, source.item)
  else if (source.kind === 'library') emit('library', source.url)
  else void lookAtPage(source)
}

/** A page PRKS does not know can be a video of a site that the Owner added. */
async function lookAtPage(page: { url: string; host: string }): Promise<void> {
  const pick = picks
  await readPlayerSites().catch(() => {})
  if (pick !== picks) return
  if (siteVideo(page.url, playerSites.value?.added ?? [])) emit('entry', page.url)
  else link.value = page
}

async function take(files: readonly File[]): Promise<void> {
  const pick = ++picks
  forget()
  const [file] = files
  if (!file) return
  if (files.length > 1) {
    const { pictures, others } = await picturesOf(files)
    if (pick !== picks) return
    if (others.length) emit('files', [...files])
    else emit('pictures', pictures)
    return
  }
  const found = await fileKind(file)
  if (pick !== picks) return
  const why = refusal(found, file.name)
  if (!why) {
    const known = asKnown(file, found)
    return isPictureType(known.type) ? emit('pictures', [known]) : emit('file', known)
  }
  state.errors.file = why()
  zone.value?.focus()
}

function onPicked(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = [...input.files ?? []]
  input.value = ''
  void take(files)
}

function onDrop(event: DragEvent): void {
  dragging.value = false
  void take([...event.dataTransfer?.files ?? []])
}

/** A pasted video needs no further press. PRKS asks no service about a DOI or ISBN before one. */
function onPaste(event: ClipboardEvent): void {
  const files = [...event.clipboardData?.files ?? []]
  const text = event.clipboardData?.getData('text/plain').trim() ?? ''
  if (!text && files.length) {
    event.preventDefault()
    void take(files)
    return
  }
  if (!text || (event.target === field.value && typed.value.trim())) return
  event.preventDefault()
  picks += 1
  forget()
  typed.value = text
  field.value?.focus()
  if (['video', 'source', 'library'].includes(readTypedSource(text)?.kind ?? '')) look()
}

/** Not every address of a IIIF manifest looks like one. */
function asLibrary(url: string): void {
  stop()
  emit('library', url)
}

function reset(): void {
  picks += 1
  forget()
  typed.value = ''
  dragging.value = false
}

function stop(): void { picks += 1 }

function withoutFile(choice: 'paper' | 'entry', url = ''): void {
  stop()
  if (choice === 'paper') emit('paper')
  else emit('entry', url)
}

defineExpose({ take, reset, stop, focus: () => zone.value?.focus(), zone })
</script>

<template>
  <div class="new-file-choose" @paste="onPaste" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop">
    <div
      id="upload-drop-zone"
      ref="zone"
      class="new-file-choose__zone"
      :class="{ 'new-file-choose__zone--over': dragging }"
      tabindex="0"
      role="button"
      aria-labelledby="drop-zone-label"
      aria-describedby="drop-zone-hint work-file-error"
      :aria-invalid="state.errors.file ? 'true' : undefined"
      @click="picker?.click()"
      @keydown.enter.prevent="picker?.click()"
      @keydown.space.prevent="picker?.click()"
    >
      <PrksIcon name="upload" size="ribbon" />
      <I18nText id="drop-zone-label" tag="p" class="new-file-choose__title" keypath="addSource.drop">
        <template #choose><span class="new-file-choose__link">{{ t('addSource.choose') }}</span></template>
      </I18nText>
      <p id="drop-zone-hint" class="prks-field__help">{{ t('addSource.dropHint') }}</p>
      <input id="work-file" ref="picker" type="file" multiple class="file-input-hidden" :aria-label="t('createForms.source.file')" @click.stop @change="onPicked">
    </div>
    <p id="work-file-error" class="folder-field-error" :class="{ hidden: !state.errors.file }" data-prks-field-error="work-file" role="alert">{{ state.errors.file }}</p>

    <p class="new-file-choose__or" aria-hidden="true">{{ t('addSource.or') }}</p>

    <div class="prks-field">
      <label for="work-source-address" class="prks-sr-only">{{ t('addSource.address') }}</label>
      <div class="new-file-choose__row">
        <span class="new-file-choose__glyph" aria-hidden="true"><PrksIcon name="link" size="sm" /></span>
        <input
          id="work-source-address" ref="field" type="text" :value="typed" :placeholder="t('addSource.addressPlaceholder')" inputmode="url"
          translate="no" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="work-source-address-error"
          :aria-invalid="wrong ? 'true' : undefined" @input="onInput" @keydown.enter.exact.prevent="look"
        >
        <PrksButton icon="search" data-look-up-source @click="look">{{ t('identifier.lookUpShort') }}</PrksButton>
      </div>
      <p id="work-source-address-error" class="folder-field-error" :class="{ hidden: !wrong }" role="alert">{{ wrong?.() }}</p>
      <div role="status">
        <PrksInlineMessage v-if="link" data-unknown-address>{{ t('addSource.unknownAddress', { host: link.host }) }}</PrksInlineMessage>
      </div>
      <div v-if="link" class="new-file-choose__offers">
        <PrksButton class="new-file-choose__entry" data-entry-with-link @click="withoutFile('entry', link.url)">{{ t('addSource.entryWithLink') }}</PrksButton>
        <PrksButton class="new-file-choose__entry" variant="ghost" icon="landmark" data-address-as-library @click="asLibrary(link.url)">{{ t('addSource.library.try') }}</PrksButton>
      </div>
    </div>

    <ul class="new-file-choose__kinds" :aria-label="t('addSource.canAdd')">
      <li v-for="kind in KINDS" :key="kind.label"><PrksIcon :name="kind.icon" size="sm" /> {{ t(kind.label) }}</li>
      <li v-for="source in SOURCES" :key="source.id"><PrksIcon name="landmark" size="sm" /> {{ source.name }}</li>
    </ul>

    <div class="new-file-choose__more">
      <span class="prks-field__help">{{ t('addSource.withoutFile') }}</span>
      <PrksButton size="sm" icon="book" data-new-paper @click="withoutFile('paper')">{{ t('addSource.paper') }}</PrksButton>
      <PrksButton size="sm" icon="file-plus" data-new-entry @click="withoutFile('entry')">{{ t('addSource.entry') }}</PrksButton>
    </div>
  </div>
</template>

<style scoped>
.new-file-choose { display: grid; gap: var(--space-md); }
.new-file-choose > .folder-field-error { margin: 0; }
.new-file-choose__zone {
  display: grid;
  justify-items: center;
  align-content: center;
  gap: var(--space-xs);
  min-height: 10.5rem;
  padding: var(--space-lg);
  border: 2px dashed var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
  text-align: center;
  cursor: pointer;
}
.new-file-choose__zone :deep(.prks-icon) { --prks-icon-size: 32px; }
.new-file-choose__zone:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.new-file-choose__zone[aria-invalid="true"] { border-color: var(--danger); }
.new-file-choose__zone--over { border-style: solid; }
.new-file-choose__title {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
}
.new-file-choose__link { color: var(--accent-text); text-decoration: underline; }
.new-file-choose__or {
  display: flex;
  align-items: center;
  gap: var(--space-md);
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.new-file-choose__or::before,
.new-file-choose__or::after { flex: 1; border-top: 1px solid var(--border); content: ""; }
.new-file-choose__row { position: relative; display: flex; gap: var(--space-sm); }
.new-file-choose__row > input { flex: 1 1 0; min-width: 0; padding-inline-start: 2rem; text-overflow: ellipsis; }
.new-file-choose__glyph {
  position: absolute;
  inset-block: 0;
  inset-inline-start: var(--space-sm);
  display: flex;
  align-items: center;
  color: var(--text-secondary);
  pointer-events: none;
}
.new-file-choose__row > :deep(.prks-btn) { flex: none; }
.new-file-choose__kinds {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-sm);
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.new-file-choose__kinds > li {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  padding: var(--space-xs) var(--space-sm);
  border: 1px solid var(--border);
}
.new-file-choose__kinds :deep(svg) { color: var(--accent-text); }
.new-file-choose__offers { display: flex; flex-wrap: wrap; gap: var(--space-sm); }
.new-file-choose__more { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }

@media (max-width: 900px), (any-pointer: coarse) {
  .new-file-choose__row > input,
  .new-file-choose__row > :deep(.prks-btn),
  .new-file-choose__entry,
  .new-file-choose__more > :deep(.prks-btn) { min-height: 44px; }
}
@media (max-width: 600px) {
  .new-file-choose__more > .prks-field__help { flex: 1 0 100%; }
}
</style>
