<script setup lang="ts">
import { fileSizeText } from '../../../domain/labels'
import { t } from '../../../i18n'
import I18nText from '../../../i18n/I18nText'
import { computed, nextTick, ref } from 'vue'
import { fieldValue, setFieldValue } from '../dom'
import { CHOOSE_PDF, BAD_YOUTUBE_URL, pdfFileProblem, type SourceKind } from './save'
import { alertMessage, runtime, type VideoMeta } from './runtime'
import { useNewFileState } from './state'
import PrksPdfNotice from '../../../components/PrksPdfNotice.vue'

const props = defineProps<{
  /** Focus a control (opening its disclosure first). */
  focusControl: (el: HTMLElement | null) => void
  /** Kind switch: the doc type, counts and errors follow the new source. */
  onKindChanged: (kind: SourceKind, switched: boolean) => void
  /** Title or Channel was filled programmatically: the section counts follow. */
  onAutofilled: () => void
  /** The DOI or ISBN is no longer this file's source. */
  onIdentifierGone: () => void
  /** A PDF was chosen, or the chosen one was given up. */
  onPdf: (file: File | null) => void
}>()

const state = useNewFileState()
const dragActive = ref(false)
const withoutFile = computed(() => state.kind.value === 'reference' || state.kind.value === 'paper')

const fileInput = ref<HTMLInputElement | null>(null)
const dropZone = ref<HTMLElement | null>(null)

function formatByteSize(n: number): string {
  const bytes = Number(n)
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  const digits = (value: number) => ({ maximumFractionDigits: value >= 10 ? 0 : 1 })
  if (bytes < 1024) return fileSizeText(Math.round(bytes), 'B')
  if (bytes < 1024 * 1024) return fileSizeText(bytes / 1024, 'KB', digits(bytes / 1024))
  const mb = bytes / (1024 * 1024)
  return fileSizeText(mb, 'MB', digits(mb))
}

const fileName = computed(() => (state.pdf.value ? String(state.pdf.value.name || 'PDF') : ''))
const fileSize = computed(() => (state.pdf.value ? formatByteSize(state.pdf.value.size) : ''))

/** The title the file name gave: nobody typed it, so the PDF's own title may replace it. */
let titleFromName = ''

function clearPdf(): void {
  if (state.pdf.value) props.onPdf(null)
  state.pdf.value = null
  if (fileInput.value) fileInput.value.value = ''
}

function clearVideo(): void {
  setFieldValue('work-video-url', '')
  setFieldValue('work-video-channel', '')
  setFieldValue('work-video-published-date', '')
  setFieldValue('work-video-playlist-search', '')
  state.playlistId.value = ''
  state.setLastPreviewUrl('')
  state.setVideoMeta(null)
  state.videoEmbedUrl.value = ''
}

/** Switches the source; the other source's entry is dropped, not hidden. */
function setKind(next: SourceKind, switched = true): void {
  const prev = state.kind.value
  state.kind.value = next
  if (switched && next !== prev) {
    if (prev === 'pdf') clearPdf()
    else if (prev === 'video') clearVideo()
    else props.onIdentifierGone()
    state.clearErrors()
  }
  props.onKindChanged(next, switched && next !== prev)
}

const KINDS = [
  { kind: 'pdf', icon: 'file-text', label: 'createForms.source.pdf' },
  { kind: 'video', icon: 'play', label: 'createForms.source.youtube' },
  { kind: 'reference', icon: 'book-open', label: 'createForms.source.reference' },
  { kind: 'paper', icon: 'book', label: 'createForms.source.paper' },
] as const satisfies ReadonlyArray<{ kind: SourceKind; icon: string; label: string }>

/** Radio-group keys: arrows (and Home/End) move the choice and its focus. */
function onKindKeydown(event: KeyboardEvent): void {
  const step: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }
  const at = KINDS.findIndex(({ kind }) => kind === state.kind.value)
  let next: SourceKind | undefined
  if (event.key in step) next = KINDS[(at + step[event.key] + KINDS.length) % KINDS.length].kind
  else if (event.key === 'Home') next = KINDS[0].kind
  else if (event.key === 'End') next = KINDS[KINDS.length - 1].kind
  if (!next) return
  event.preventDefault()
  const group = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  if (next !== state.kind.value) setKind(next)
  void nextTick(() => {
    group?.querySelector<HTMLElement>(`.prks-kind-toggle__btn[data-kind="${next}"]`)?.focus()
  })
}

/** Each pick's number: a slow check of an earlier pick never overrides a later one. */
let pickSeq = 0

function refuseFile(message: string): void {
  state.clearErrors()
  state.errors.file = message
  // A refused replacement leaves no file chosen, not the earlier one under the refusal.
  clearPdf()
  props.focusControl(dropZone.value)
}

async function handleFile(file: File | null | undefined): Promise<void> {
  if (state.kind.value === 'video') {
    void alertMessage(t('createForms.source.videoModeNotice'), t('common.dialogTitle.notice'))
    return
  }
  if (!file) return
  const pick = ++pickSeq
  const name = String(file.name || '').toLowerCase()
  const isPdf = name.endsWith('.pdf') || file.type === 'application/pdf'
  if (!isPdf) {
    refuseFile(CHOOSE_PDF())
    return
  }
  // An empty file, or one without a PDF header, is refused here, as the server would (#772).
  const problem = await pdfFileProblem(file)
  if (pick !== pickSeq || state.kind.value !== 'pdf') return
  if (problem) {
    refuseFile(problem)
    return
  }
  if (state.pdf.value) props.onPdf(null)
  state.pdf.value = file
  state.errors.file = ''
  const title = document.getElementById('work-title')
  if (title instanceof HTMLInputElement && !title.value) {
    title.value = file.name.replace(/\.pdf$/i, '').replace(/_/g, ' ')
    titleFromName = title.value
  }
  props.onPdf(file)
}

/** Title is free for the PDF's own: empty, or as the file name gave it. */
function titleIsOpen(): boolean {
  const title = fieldValue('work-title')
  return !title.trim() || title === titleFromName
}

function browse(): void {
  if (!state.pdf.value) fileInput.value?.click()
}

function onZoneKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  if (state.pdf.value) return
  event.preventDefault()
  fileInput.value?.click()
}

function onDrop(event: DragEvent): void {
  dragActive.value = false
  const files = event.dataTransfer?.files
  if (files && files.length) void handleFile(files[0])
}

function onFileChange(event: Event): void {
  const input = event.target
  if (input instanceof HTMLInputElement && input.files && input.files.length) void handleFile(input.files[0])
}

/** Editing the URL voids the last preview; it is fetched again on blur. */
function onVideoInput(): void {
  state.errors.videoUrl = ''
  // A preview still in flight is for the old URL: it must not fill this draft.
  state.nextPreviewSeq()
  if (fieldValue('work-video-url').trim() === state.getLastPreviewUrl().trim()) return
  state.setVideoMeta(null)
  state.videoEmbedUrl.value = ''
}

/**
 * Shows the YouTube preview and fills Title and Channel from oEmbed. The
 * fetch can outlast the dialog (Cancel stays usable) and URL A then B can
 * resolve out of order: a result lands only in this opening, for the latest
 * request. Resolves to the details, or null.
 */
async function previewVideo(rawUrl: string): Promise<VideoMeta | null> {
  const url = String(rawUrl || '').trim()
  const opening = state.currentOpening()
  const seq = state.nextPreviewSeq()
  const still = () => state.isOpening(opening) && state.isPreviewSeq(seq)
  const known = state.getVideoMeta()
  if (url && url === state.getLastPreviewUrl().trim() && known) return known

  state.setVideoMeta(null)
  state.videoEmbedUrl.value = ''
  if (!url) {
    state.setLastPreviewUrl('')
    return null
  }
  const w = runtime()
  const videoId = typeof w.prksExtractYoutubeVideoId === 'function' ? w.prksExtractYoutubeVideoId(url) : ''
  if (videoId) state.videoEmbedUrl.value = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}`

  try {
    if (!videoId) throw new Error('not a recognized YouTube URL')
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {
      method: 'GET',
    })
    if (!still()) return null
    if (res.ok) {
      const meta = (await res.json().catch(() => null)) as VideoMeta | null
      if (!still()) return null
      if (meta && typeof meta === 'object') {
        state.setVideoMeta(meta)
        if (!fieldValue('work-title').trim() && meta.title) setFieldValue('work-title', String(meta.title).trim())
        if (!fieldValue('work-video-channel').trim() && meta.author_name) {
          setFieldValue('work-video-channel', String(meta.author_name).trim())
        }
        props.onAutofilled()
      }
    }
  } catch {
    /* the preview is optional */
  }
  if (!still()) return state.getVideoMeta()
  state.setLastPreviewUrl(url)
  return state.getVideoMeta()
}

function isValidYoutubeUrl(url: string): boolean {
  const extract = runtime().prksExtractYoutubeVideoId
  return typeof extract === 'function' && !!extract(url)
}

function onVideoBlur(): void {
  const url = fieldValue('work-video-url').trim()
  if (url && !isValidYoutubeUrl(url)) state.errors.videoUrl = BAD_YOUTUBE_URL()
  void previewVideo(url)
}

/** Focus target when the dialog opens: the source, unless a PDF is chosen. */
function initialControl(): HTMLElement | null {
  if (state.kind.value === 'video') return document.getElementById('work-video-url')
  // On a touch screen the keyboard would cover the scan button.
  if (state.kind.value === 'paper' && window.matchMedia?.('(pointer: coarse)').matches) return document.querySelector<HTMLElement>('[data-scan-barcode]')
  if (withoutFile.value) return document.getElementById('work-identifier')
  if (state.pdf.value) return document.getElementById('work-title')
  return dropZone.value || document.getElementById('work-title')
}

function reset(): void {
  clearPdf()
  clearVideo()
  titleFromName = ''
  dragActive.value = false
  setKind('pdf', false)
}

defineExpose({ setKind, titleIsOpen, previewVideo, isValidYoutubeUrl, initialControl, reset })
</script>

<template>
  <section class="prks-create-section prks-create-section--source" aria-labelledby="work-create-source-heading">
    <div class="prks-create-section__head">
      <h4 id="work-create-source-heading" class="prks-create-section__title">{{ t('createForms.source.heading') }}</h4>
      <span class="prks-field__required">{{ t('common.required') }}</span>
      <p id="work-file-kind-label" class="prks-sr-only">{{ t('createForms.source.type') }}</p>
      <input id="work-source-kind" type="hidden" :value="state.kind.value">
      <div class="prks-kind-toggle prks-kind-toggle--compact" role="radiogroup" aria-labelledby="work-file-kind-label" @keydown="onKindKeydown">
        <button
          v-for="choice in KINDS"
          :key="choice.kind"
          type="button"
          class="prks-kind-toggle__btn"
          :class="{ 'is-active': state.kind.value === choice.kind }"
          :data-kind="choice.kind"
          role="radio"
          :aria-checked="state.kind.value === choice.kind ? 'true' : 'false'"
          :tabindex="state.kind.value === choice.kind ? 0 : -1"
          @click="setKind(choice.kind)"
        >
          <span class="prks-kind-toggle__icon"><i :data-lucide="choice.icon" class="prks-icon" aria-hidden="true"></i></span>
          <span class="prks-kind-toggle__label">{{ t(choice.label) }}</span>
        </button>
      </div>
    </div>

    <div id="upload-source-pdf" :class="{ hidden: state.kind.value !== 'pdf' }">
      <div
        id="upload-drop-zone"
        ref="dropZone"
        class="preview-pane"
        :class="{ 'preview-pane--compact': !!state.pdf.value, active: dragActive }"
        tabindex="0"
        role="button"
        aria-labelledby="drop-zone-label"
        aria-describedby="work-file-error"
        :aria-invalid="state.errors.file ? 'true' : undefined"
        @click="browse"
        @keydown="onZoneKeydown"
        @dragover.prevent="dragActive = true"
        @dragleave="dragActive = false"
        @drop.prevent="onDrop"
      >
        <div id="drop-zone-prompt" class="drop-zone drop-zone--inline" :class="{ hidden: !!state.pdf.value }">
          <span class="drop-zone__icon"><i data-lucide="file-text" class="prks-icon" aria-hidden="true"></i></span>
          <I18nText id="drop-zone-label" tag="p" keypath="createForms.source.drop"><template #sub><span class="drop-zone__label-sub">{{ t('createForms.source.dropSub') }}</span></template></I18nText>
        </div>
        <div id="upload-selected-file" class="upload-selected-file" :class="{ hidden: !state.pdf.value }">
          <span class="upload-selected-file__icon" aria-hidden="true"><i data-lucide="file-text" class="prks-icon"></i></span>
          <div class="upload-selected-file__meta">
            <p class="upload-selected-file__kind">{{ t('createForms.source.pdf') }}</p>
            <p id="upload-selected-file-name" class="upload-selected-file__name">{{ fileName }}</p>
            <p id="upload-selected-file-size" class="upload-selected-file__size">{{ fileSize }}</p>
          </div>
          <button
            id="upload-pdf-change-btn"
            type="button"
            class="prks-btn prks-btn--secondary prks-btn--sm"
            :title="t('createForms.source.changeTitle')"
            @click.stop="clearPdf"
          >{{ t('createForms.source.change') }}</button>
        </div>
        <input
          id="work-file"
          ref="fileInput"
          type="file"
          accept=".pdf,application/pdf"
          class="file-input-hidden"
          :aria-label="t('createForms.source.file')"
          aria-required="true"
          :disabled="state.kind.value !== 'pdf'"
          @click.stop
          @change="onFileChange"
        >
      </div>
      <PrksPdfNotice :source="state.pdf.value" />
      <p
        id="work-file-error"
        class="folder-field-error"
        :class="{ hidden: !state.errors.file }"
        data-prks-field-error="work-file"
        role="alert"
      >{{ state.errors.file }}</p>
      <p class="prks-field__help" role="status">
        <template v-if="state.pdfProblem.value">{{ t(state.pdfProblem.value === 'protected' ? 'createForms.source.protected' : 'createForms.source.unreadable') }}</template>
      </p>
      <slot name="file-note" />
    </div>

    <div v-show="withoutFile"><slot name="identifier" /></div>

    <div id="work-video-url-row" class="prks-field" :class="{ hidden: state.kind.value !== 'video' }">
      <label for="work-video-url">{{ t('createForms.source.youtubeUrl') }}</label>
      <input
        id="work-video-url"
        type="url"
        placeholder="https://www.youtube.com/watch?v=…"
        translate="no"
        autocomplete="off"
        aria-required="true"
        aria-describedby="work-video-url-hint work-video-url-error"
        :aria-invalid="state.errors.videoUrl ? 'true' : undefined"
        @input="onVideoInput"
        @blur="onVideoBlur"
      >
      <p
        id="work-video-url-error"
        class="folder-field-error"
        :class="{ hidden: !state.errors.videoUrl }"
        data-prks-field-error="work-video-url"
        role="alert"
      >{{ state.errors.videoUrl }}</p>
      <p id="work-video-url-hint" class="meta-row meta-row--hint meta-row--compact">{{ t('createForms.source.youtubeHint') }}</p>
      <div id="upload-viewer" class="upload-video-preview" :class="{ hidden: !state.videoEmbedUrl.value }">
        <div v-if="state.videoEmbedUrl.value" class="prks-video-preview">
          <div class="prks-video-preview__frame">
            <iframe
              :title="t('createForms.source.preview')"
              :src="state.videoEmbedUrl.value"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              referrerpolicy="strict-origin-when-cross-origin"
              allowfullscreen
            ></iframe>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
