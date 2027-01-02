<script setup lang="ts">
import { formatters, t } from '../../../i18n'
import { joinFacts } from '../../../i18n/bidi'
import { readLibrarySource, type LibrarySource } from '../../../api/pictures'
import { readSourceItem, rightsText, viewText, type SourceItem } from '../../../api/sources'
import { PrksApiError } from '../../../api/http'
import { readVideoDetails, type VideoDetailsResult } from '../../../api/video-details'
import { itemOf, type SourceAddress } from '../../../domain/sources'
import { readVideo, videoSiteName } from '../../../domain/video-sites'
import { computed, nextTick, ref, watch } from 'vue'
import PrksButton from '../../../components/PrksButton.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import PrksIcon from '../../../components/PrksIcon.vue'
import type { Identifier } from '../../../domain/identifiers'
import { asKnown, fileKind } from '../../add-source/file-kind'
import { refusal } from '../../add-source/refusal'
import { picturesOf } from '../../pictures/add'
import { pictureTitle } from '../../pictures/formats'
import { rightsName } from '../../pictures/rights'
import { bookTitle, isBookType } from '../../book/formats'
import { isTextType, textTitle } from '../../text-file/formats'
import TextPreview from '../../text-file/TextPreview.vue'
import { isSoundType, soundTitle } from '../../sound/formats'
import { isVideoType, videoTitle } from '../../video-file/formats'
import { browserPlays, type Plays } from '../../video-file/plays'
import { siteVideo } from '../../../domain/player-sites'
import { playerSites, readPlayerSites } from '../../player-sites/sites'
import { fieldValue, setFieldValue } from '../dom'
import { captureDialogBaseline, isDialogDirty, isDialogOpen } from '../../../modal/dialogs'
import { formatByteSize } from './byte-size'
import NewFileChoose from './NewFileChoose.vue'
import NewFileLibrary from './NewFileLibrary.vue'
import NewFileItem from './NewFileItem.vue'
import NewFilePictures from './NewFilePictures.vue'
import { BAD_VIDEO_URL, ONE_FILE, type SourceKind } from './save'
import { alertMessage } from './runtime'
import { useNewFileState, type ItemKeep } from './state'
import PrksPdfNotice from '../../../components/PrksPdfNotice.vue'

const props = defineProps<{
  /** Focus a control (opening its disclosure first). */
  focusControl: (el: HTMLElement | null) => void
  /** Kind switch: the doc type, counts and errors follow the new source. */
  onKindChanged: (kind: SourceKind | null) => void
  /** Title or Channel was filled programmatically: the section counts follow. */
  onAutofilled: () => void
  /** The DOI or ISBN is no longer this file's source. */
  onIdentifierGone: () => void
  /** A DOI or ISBN was entered as the source. */
  onIdentifier: (identifier: Identifier) => void
  /** A PDF, a recording or an e-book was chosen, or the chosen one was given up. */
  onPdf: (file: File | null) => void
  /** What an outside source, a library or an added video site says, or null when it is no longer the source. */
  onItem: (fields: Record<string, string> | null) => void
  /** The title of what is kept of the item now: one part, or the whole. */
  onItemTitle: (title: string) => void
  /** Counts what was looked up by DOI or ISBN, so that an older answer of a site is dropped. */
  lookUps: () => number
  /** Several files were given. */
  onFiles: (files: File[]) => void
}>()

const state = useNewFileState()
/** The site of the video in the address field. */
const siteName = ref('')
const choose = ref<InstanceType<typeof NewFileChoose> | null>(null)
const withoutFile = computed(() => state.kind.value === 'reference' || state.kind.value === 'paper')

const fileName = computed(() => (state.pdf.value ? String(state.pdf.value.name || 'PDF') : ''))
const picturesSize = computed(() => formatByteSize(state.pictures.value.reduce((all, one) => all + one.size, 0)))
const fileSize = computed(() => (state.pdf.value ? formatByteSize(state.pdf.value.size) : ''))

/** The title the source gave: nobody typed it, so it goes with the source. */
let ownTitle = ''

function fillTitle(text: string): void {
  if (fieldValue('work-title').trim() || !text) return
  setFieldValue('work-title', text)
  ownTitle = text
}

function dropTitle(): void {
  if (ownTitle && fieldValue('work-title') === ownTitle) setFieldValue('work-title', '')
  ownTitle = ''
}

function clearPdf(): void {
  if (!state.pdf.value) return
  props.onPdf(null)
  state.pdf.value = null
  dropTitle()
}

function clearPictures(): void {
  if (!state.pictures.value.length) return
  state.pictures.value = []
  dropTitle()
}

let ownChannel = ''
/** The address an entry was made for. */
let ownAddress = ''

/** The site of the address, when its videos play in PRKS. */
const playsAt = ref('')

function clearAddress(): void {
  if (playsAt.value) props.onItem(null)
  playsAt.value = ''
  if (ownAddress && fieldValue('work-pdf-source-url') === ownAddress) setFieldValue('work-pdf-source-url', '')
  ownAddress = ''
}

function clearVideo(): void {
  // Details still on their way are for a video that is gone.
  state.nextPreviewSeq()
  dropTitle()
  setFieldValue('work-video-url', '')
  setFieldValue('work-video-channel', '')
  setFieldValue('work-video-published-date', '')
  setFieldValue('work-video-playlist-search', '')
  ownChannel = ''
  state.playlistId.value = ''
  state.setLastPreviewUrl('')
  state.videoMeta.value = null
  siteName.value = ''
}

let itemQuestions = 0

function clearItem(): void {
  itemQuestions += 1
  if (!state.itemAddress.value) return
  state.itemAddress.value = state.item.value = state.sourcePdf.value = state.itemFile.value = null
  state.part.value = ''
  state.keep.value = 'entry'
  props.onItem(null)
  clearAddress()
}

const item = computed(() => (typeof state.item.value === 'object' ? state.item.value : null))
const itemSite = computed(() => state.itemAddress.value?.source.nameInText ?? '')

/** The one part that the player keeps: the chosen one, or the only one. */
function keptPart(of: SourceItem): SourceItem['parts'][number] | undefined {
  if (state.keep.value !== 'player') return undefined
  return of.parts.length === 1 ? of.parts[0] : of.parts.find((one) => one.id === state.part.value)
}

const itemTitle = (of: SourceItem) => keptPart(of)?.title || of.fields.title || ''

/** The people and the other details are of the whole item, and somebody can have changed them. */
function retitle(): void {
  if (item.value) props.onItemTitle(itemTitle(item.value))
}

// Only the player keeps one part; a PDF and an entry are of the whole item.
watch(state.keep, () => {
  state.errors.itemFile = ''
  retitle()
})

function firstChoice(of: SourceItem): ItemKeep {
  const plays = of.playable && (of.medium === 'audio' || of.medium === 'video')
  if (of.saving === 'automatic' && of.pdfs.length && !plays) return 'pdf'
  return of.playable ? 'player' : 'entry'
}

async function askSource(): Promise<void> {
  const address = state.itemAddress.value
  if (!address) return
  const opening = state.currentOpening()
  const question = ++itemQuestions
  state.item.value = 'asking'
  let found: SourceItem | 'missing' | 'silent' | 'busy'
  try {
    found = await readSourceItem(address.source.id, itemOf(address))
  } catch (error) {
    const status = error instanceof PrksApiError ? error.status : 0
    found = status === 404 ? 'missing' : status === 503 ? 'busy' : 'silent'
  }
  if (question !== itemQuestions || !state.isOpening(opening)) return
  if (typeof found === 'object') {
    state.part.value = found.parts.length > 1 ? found.parts.find((one) => one.id === address.id)?.id ?? '' : ''
    state.sourcePdf.value = found.pdfs[0] ?? null
    state.keep.value = firstChoice(found)
  }
  state.item.value = found
  if (typeof found !== 'object') return
  if (fieldValue('work-pdf-source-url') === ownAddress) {
    ownAddress = found.url
    setFieldValue('work-pdf-source-url', found.url)
  }
  props.onItem({ ...found.fields, title: itemTitle(found) })
}

/** A PDF that somebody downloaded from the source: the fields that the record filled stay. */
async function takeItemFile(file: File): Promise<void> {
  const pick = ++sourceChanges
  const found = await fileKind(file)
  const why = refusal(found, file.name) ?? (found.kind === 'pdf' ? null : () => t('addSource.refused.itemNotPdf'))
  if (pick !== sourceChanges) return
  if (why) {
    void alertMessage(why(), t('common.dialogTitle.notice'))
    return
  }
  state.keep.value = 'file'
  state.itemFile.value = file
  state.errors.itemFile = ''
}

let libraryUrl = ''
let libraryQuestions = 0
const library = computed(() => (typeof state.library.value === 'object' ? state.library.value : null))

function clearLibrary(): void {
  libraryQuestions += 1
  if (!state.library.value) return
  state.library.value = null
  props.onItem(null)
  clearAddress()
}

async function askLibrary(): Promise<void> {
  const opening = state.currentOpening()
  const question = ++libraryQuestions
  state.library.value = 'asking'
  let found: LibrarySource | 'missing' | 'several' | 'tooMany' | 'silent'
  try {
    found = await readLibrarySource(libraryUrl)
  } catch (error) {
    const code = error instanceof PrksApiError ? error.code ?? '' : ''
    found = code === 'IIIF_COLLECTION' ? 'several' : code === 'IIIF_TOO_MANY_PAGES' ? 'tooMany' : /^IIIF_(?!UNAVAILABLE)/.test(code) ? 'missing' : 'silent'
  }
  if (question !== libraryQuestions || !state.isOpening(opening)) return
  state.library.value = found
  if (typeof found !== 'object') return
  const page = found.homepage || found.manifest_url
  if (fieldValue('work-pdf-source-url') === ownAddress) {
    ownAddress = page
    setFieldValue('work-pdf-source-url', page)
  }
  props.onItem(found.fields)
}

/** Counts the choices of a source, so that a slow read of an older file is dropped. */
let sourceChanges = 0

/** The source changes; what belongs to the old one goes, and the other fields stay. */
function setKind(next: SourceKind | null): void {
  sourceChanges += 1
  const prev = state.kind.value
  const untouched = !ONE_FILE.has(next) && next !== 'pictures' && next !== 'video' && isDialogOpen('work-modal') && !isDialogDirty('work-modal')
  state.kind.value = next
  if (next !== prev) {
    if (ONE_FILE.has(prev)) clearPdf()
    else if (prev === 'pictures') clearPictures()
    else if (prev === 'video') clearVideo()
    else if (prev === 'source') clearItem()
    else if (prev === 'library') clearLibrary()
    else if (prev && next !== 'reference' && next !== 'paper') {
      props.onIdentifierGone()
      clearAddress()
    }
    state.clearErrors()
  }
  props.onKindChanged(next)
  // The kind alone is nothing to lose: closing asks only for what was typed or chosen after it.
  if (untouched) captureAfterRender()
}

function captureAfterRender(): void {
  const opening = state.currentOpening()
  void nextTick(() => {
    if (state.isOpening(opening) && isDialogOpen('work-modal')) captureDialogBaseline('work-modal')
  })
}

/** Back to the first step. */
function giveUp(): void {
  setKind(null)
  choose.value?.reset()
  void nextTick(() => choose.value?.focus())
}

function goOn(kind: SourceKind): void {
  setKind(kind)
  void nextTick(() => props.focusControl(initialControl()))
}

function takeFile(file: File): void {
  const kind = isSoundType(file.type) ? 'sound' : isVideoType(file.type) ? 'film' : isBookType(file.type) ? 'ebook' : isTextType(file.type) ? 'text' : 'pdf'
  clearPdf()
  goOn(kind)
  state.pdf.value = file
  const name = kind === 'sound' ? soundTitle(file.name) : kind === 'film' ? videoTitle(file.name) : kind === 'ebook' ? bookTitle(file.name) : kind === 'text' ? textTitle(file.name) : file.name.replace(/\.pdf$/i, '')
  fillTitle(name.replace(/_/g, ' '))
  if (kind !== 'film') props.onPdf(file)
}

const text = computed(() => (state.kind.value === 'text' && state.pdf.value instanceof File ? state.pdf.value : null))
const plays = ref<Plays | null>(null)
watch(() => state.kind.value === 'film' && state.pdf.value instanceof File ? state.pdf.value : null, async (film) => {
  plays.value = null
  state.triesFilm.value = Boolean(film)
  if (!film) return
  const opening = state.currentOpening()
  const found = await browserPlays(film)
  // A form that was closed meanwhile sends no file.
  if (state.pdf.value !== film || !state.isOpening(opening)) return
  plays.value = found
  state.triesFilm.value = false
  props.onPdf(film)
})
const filmProblem = computed(() => {
  if (plays.value === 'no') return t('addSource.film.unplayable')
  if (plays.value === 'unknown') return t('addSource.film.unknown')
  if (plays.value === 'sound') return t('addSource.film.onlySound')
  return plays.value === 'here' ? t('addSource.film.notEverywhere') : ''
})

function takePictures(files: readonly File[]): void {
  clearPictures()
  goOn('pictures')
  state.pictures.value = [...files]
  fillTitle(pictureTitle(files[0]!.name).replace(/_/g, ' '))
}
/** The last picture was left out. */
watch(state.pictures, (now, before) => {
  if (!now.length && before.length && state.kind.value === 'pictures') giveUp()
})

function takeVideo(url: string): void {
  goOn('video')
  setFieldValue('work-video-url', url)
  void previewVideo(url)
}

function takeItem(url: string, address: SourceAddress): void {
  goOn('source')
  state.itemAddress.value = address
  ownAddress = url
  setFieldValue('work-pdf-source-url', url)
  void askSource()
}

function takeLibrary(url: string): void {
  goOn('library')
  libraryUrl = ownAddress = url
  setFieldValue('work-pdf-source-url', url)
  void askLibrary()
}

function takeIdentifier(identifier: Identifier): void {
  goOn('reference')
  props.onIdentifier(identifier)
}

function takeEntry(url: string): void {
  goOn('reference')
  if (!url) return
  ownAddress = url
  setFieldValue('work-pdf-source-url', url)
  void nextTick(props.onAutofilled)
  void askAddedSite(url)
}

/** The address can be a video of a site that the Owner added: PRKS then asks the site for its title. */
async function askAddedSite(url: string): Promise<void> {
  const opening = state.currentOpening()
  const lookUps = props.lookUps()
  const choice = sourceChanges
  const still = () => state.isOpening(opening) && props.lookUps() === lookUps && sourceChanges === choice
    && fieldValue('work-pdf-source-url').trim() === url
  try {
    await readPlayerSites()
    const found = siteVideo(url, playerSites.value?.added ?? [])
    if (!found || !still()) return
    playsAt.value = found.site.host
    props.onItem({ doc_type: 'online' })
    const { title, author } = await readVideoDetails(url)
    if (still()) props.onItem({ doc_type: 'online', title, author_text: author })
  } catch {
    /* The entry can be created without them. */
  }
}

function takeFiles(files: readonly File[]): void {
  void choose.value?.take(files)
}

/** Title is free for the PDF's own: empty, or as the file name gave it. */
function titleIsOpen(): boolean {
  const title = fieldValue('work-title')
  return !title.trim() || title === ownTitle
}

/** A file dropped on the chosen source takes its place; a file PRKS cannot take leaves it. */
async function onDrop(event: DragEvent): Promise<void> {
  const files = [...event.dataTransfer?.files ?? []]
  if (!files.length) return
  if (files.length === 1 && item.value?.saving === 'by_hand') return takeItemFile(files[0]!)
  const drop = ++sourceChanges
  const [found, { pictures, others }] = await Promise.all([fileKind(files[0]!), picturesOf(files)])
  if (drop !== sourceChanges) return
  const why = files.length === 1 ? refusal(found, files[0]!.name) : null
  // Pictures that are dropped on pictures are further pages.
  if (!others.length) {
    if (state.kind.value === 'pictures') state.pictures.value = [...state.pictures.value, ...pictures]
    else takePictures(pictures)
  } else if (files.length > 1) props.onFiles(files)
  else if (why) void alertMessage(why(), t('common.dialogTitle.notice'))
  else takeFile(asKnown(files[0]!, found))
}

/** Editing the URL voids the last preview; it is fetched again on blur. */
function onVideoInput(): void {
  state.errors.videoUrl = ''
  // A preview still in flight is for the old URL: it must not fill this draft.
  state.nextPreviewSeq()
  if (fieldValue('work-video-url').trim() === state.getLastPreviewUrl() && details.value) return
  state.setLastPreviewUrl('')
  state.videoMeta.value = null
  // What the old video gave is not for the next one.
  dropTitle()
  if (ownChannel && fieldValue('work-video-channel') === ownChannel) setFieldValue('work-video-channel', '')
  ownChannel = ''
}

const details = computed(() => (typeof state.videoMeta.value === 'object' ? state.videoMeta.value : null))

/**
 * Asks PRKS what the site says about the video, and fills Title and Channel.
 * The question can outlast the dialog (Cancel stays usable) and URL A then B
 * can resolve out of order: a result lands only in this opening, for the
 * latest request. Resolves to the details, or null.
 */
async function previewVideo(rawUrl: string): Promise<VideoDetailsResult | null> {
  const url = String(rawUrl || '').trim()
  if (url && url === state.getLastPreviewUrl() && details.value) return details.value
  const opening = state.currentOpening()
  const seq = state.nextPreviewSeq()
  const still = () => state.isOpening(opening) && state.isPreviewSeq(seq)
  state.setLastPreviewUrl(url)
  state.videoMeta.value = null
  const video = readVideo(url)
  siteName.value = video ? videoSiteName(video.provider) : ''
  if (!video) return null
  state.videoMeta.value = 'asking'
  let found: VideoDetailsResult | null = null
  try {
    found = await readVideoDetails(url)
  } catch {
    /* The file can be created without them. */
  }
  if (!still()) return null
  state.videoMeta.value = found ?? 'silent'
  if (!found) return null
  if (titleIsOpen()) dropTitle()
  fillTitle(found.title)
  const channel = fieldValue('work-video-channel').trim()
  if ((!channel || channel === ownChannel) && found.author) {
    ownChannel = found.author
    setFieldValue('work-video-channel', ownChannel)
  }
  props.onAutofilled()
  return found
}

function onVideoBlur(): void {
  const url = fieldValue('work-video-url').trim()
  if (url && !readVideo(url)) state.errors.videoUrl = BAD_VIDEO_URL()
  void previewVideo(url)
}

const videoFacts = computed(() => {
  const seconds = details.value?.seconds
  return joinFacts([
    details.value?.author ?? '',
    seconds ? formatters().number(Math.max(1, Math.round(seconds / 60)), { style: 'unit', unit: 'minute' }) : '',
  ])
})

const itemFacts = computed(() => {
  const of = item.value
  return of ? joinFacts([
    of.fields.author_text ?? '', of.fields.year ?? '', of.pages ? t('addSource.item.pages', { count: of.pages }) : '',
    of.version ? t('addSource.item.version', { version: of.version }) : '', rightsText(of.rights), viewText(of),
  ]) : ''
})
const libraryFacts = computed(() => {
  const source = library.value
  return source ? joinFacts([
    source.fields.author_text ?? '', source.fields.year ?? '', source.shelfmark, t('addSource.item.pages', { count: source.page_count }),
    rightsName(source.rights_url) || (source.rights_url ? '' : source.rights_note),
  ]) : ''
})
const picture = computed(() => details.value?.picture ?? item.value?.picture ?? library.value?.picture)

/** Where the person goes on: the first field the source leaves open. */
function initialControl(): HTMLElement | null {
  if (!state.kind.value) return choose.value?.zone ?? null
  // On a touch screen the keyboard would cover what the source filled in.
  if (window.matchMedia?.('(pointer: coarse)').matches) return document.querySelector<HTMLElement>(state.kind.value === 'paper' ? '[data-scan-barcode]' : '#upload-pdf-change-btn')
  if (state.kind.value === 'paper') return document.getElementById('work-identifier')
  return document.getElementById('work-title')
}

/** The dialog closed: a file still being read is not taken into the next one. */
function stop(): void {
  sourceChanges += 1
  choose.value?.stop()
}

function reset(): void {
  clearPdf()
  clearPictures()
  clearVideo()
  clearItem()
  clearLibrary()
  clearAddress()
  ownTitle = ''
  choose.value?.reset()
  setKind(null)
}

const problemText = computed(() => {
  const locked = state.pdfProblem.value === 'protected'
  if (state.kind.value === 'ebook') return t(locked ? 'createForms.source.bookProtected' : 'createForms.source.bookDamaged')
  return t(locked ? 'createForms.source.protected' : 'createForms.source.unreadable')
})

const chosen = computed(() => {
  switch (state.kind.value) {
    case 'pdf': return { icon: 'file-text', kind: t('createForms.source.pdf') }
    case 'sound': return { icon: 'music', kind: t('addSource.chosen.sound') }
    case 'film': return { icon: 'film', kind: t('addSource.chosen.film') }
    case 'ebook': return { icon: 'book-open', kind: t('addSource.chosen.ebook') }
    case 'text': return { icon: 'scroll-text', kind: t(text.value?.type === 'text/markdown' ? 'addSource.chosen.markdown' : 'addSource.chosen.text') }
    case 'pictures': return { icon: 'image', kind: t('addSource.chosen.pictures', { count: state.pictures.value.length }) }
    case 'video': return { icon: 'play', kind: siteName.value ? t('addSource.chosen.video', { site: siteName.value }) : t('addSource.kind.video') }
    case 'source': return { icon: 'landmark', kind: t('addSource.item.from', { site: itemSite.value }) }
    case 'library': return { icon: 'landmark', kind: library.value?.holder ? t('addSource.library.fromHolder', { holder: library.value.holder }) : t('addSource.library.from') }
    case 'paper': return { icon: 'book', kind: t('addSource.chosen.paper') }
    case 'reference': return { icon: 'file-plus', kind: t('addSource.chosen.reference') }
    default: return null
  }
})

defineExpose({ setKind, keptPart, takeFiles, titleIsOpen, previewVideo, initialControl, reset, stop })
</script>

<template>
  <section class="prks-create-section prks-create-section--source" aria-labelledby="work-create-source-heading">
    <h4 id="work-create-source-heading" class="prks-sr-only">{{ t('createForms.source.heading') }}</h4>
    <input id="work-source-kind" type="hidden" :value="state.kind.value ?? ''">

    <NewFileChoose
      v-show="!state.kind.value" ref="choose"
      @file="takeFile" @pictures="takePictures" @files="props.onFiles" @video="takeVideo" @source="takeItem" @library="takeLibrary" @identifier="takeIdentifier" @entry="takeEntry" @paper="goOn('paper')"
    />

    <div v-if="chosen" id="upload-selected-file" class="upload-selected-file" @dragover.prevent @drop.prevent="onDrop">
      <img v-if="picture" class="new-file-video-picture" :class="{ 'new-file-item-picture': item || library }" :src="picture" alt="">
      <span v-else class="upload-selected-file__icon" aria-hidden="true"><PrksIcon :name="chosen.icon" /></span>
      <div class="upload-selected-file__meta">
        <p v-if="!details && !item && !library" class="upload-selected-file__kind">{{ chosen.kind }}</p>
        <template v-if="state.pdf.value">
          <p id="upload-selected-file-name" class="upload-selected-file__name">{{ fileName }}</p>
          <p id="upload-selected-file-size" class="upload-selected-file__size">{{ fileSize }}</p>
          <p v-if="state.triesFilm.value" class="upload-selected-file__size" role="status" data-prks-film-tries>{{ t('addSource.film.tries') }}</p>
        </template>
        <p v-else-if="state.kind.value === 'pictures'" class="upload-selected-file__size">{{ picturesSize }}</p>
        <div v-else-if="state.kind.value === 'video'" data-prks-video-details role="status">
          <template v-if="details">
            <p class="upload-selected-file__name new-file-video-title">{{ details.title }}</p>
            <p v-if="videoFacts" class="upload-selected-file__size">{{ videoFacts }}</p>
            <p class="upload-selected-file__size">{{ chosen.kind }}</p>
          </template>
          <p v-else-if="state.videoMeta.value" class="upload-selected-file__size">
            {{ t(state.videoMeta.value === 'asking' ? 'createForms.source.videoLooking' : 'createForms.source.videoSilent', { site: siteName }) }}
          </p>
        </div>
        <p v-else-if="playsAt" class="upload-selected-file__size" role="status" data-prks-plays-here>{{ t('addSource.playsHere', { site: playsAt }) }}</p>
        <div v-else-if="state.kind.value === 'source'" data-prks-source-details role="status">
          <template v-if="item">
            <p class="upload-selected-file__name new-file-video-title">{{ item.fields.title || item.id }}</p>
            <p v-if="itemFacts" class="upload-selected-file__size">{{ itemFacts }}</p>
            <p class="upload-selected-file__size">{{ chosen.kind }}</p>
          </template>
          <p v-else-if="state.item.value === 'asking'" class="upload-selected-file__size">{{ t('addSource.item.asking', { site: itemSite }) }}</p>
        </div>
        <div v-else-if="state.kind.value === 'library'" data-prks-library-details role="status">
          <template v-if="library">
            <p class="upload-selected-file__name new-file-video-title">{{ library.fields.title || library.shelfmark }}</p>
            <p class="upload-selected-file__size">{{ libraryFacts }}</p>
            <p v-if="library.rights_url && !rightsName(library.rights_url)" class="upload-selected-file__size">
              <a :href="library.rights_url" target="_blank" rel="noopener noreferrer" data-library-terms>{{ t('pictures.library.terms') }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
            </p>
            <p class="upload-selected-file__size">{{ chosen.kind }}</p>
          </template>
          <p v-else-if="state.library.value === 'asking'" class="upload-selected-file__size">{{ t('addSource.library.asking') }}</p>
        </div>
      </div>
      <PrksButton id="upload-pdf-change-btn" size="sm" :title="t('addSource.changeTitle')" :disabled="state.busy.value" @click="giveUp">{{ t('addSource.change') }}</PrksButton>
    </div>
    <PrksInlineMessage v-if="filmProblem" tone="warning" status data-prks-film-problem>{{ filmProblem }}</PrksInlineMessage>
    <slot name="upload" />
    <NewFilePictures v-if="state.kind.value === 'pictures'" />
    <TextPreview v-if="text" :source="text" />
    <NewFileItem v-if="state.kind.value === 'source'" @again="askSource" @part="retitle" @file="takeItemFile" />
    <NewFileLibrary v-if="state.kind.value === 'library'" @again="askLibrary" />
    <template v-if="state.kind.value === 'pdf' || state.kind.value === 'ebook'">
      <PrksPdfNotice v-if="state.kind.value === 'pdf'" :source="state.pdf.value" />
      <p v-if="state.pdfProblem.value" class="prks-field__help" role="status">
        {{ problemText }}
      </p>
    </template>
    <slot v-if="state.kind.value === 'pdf' || state.kind.value === 'source'" name="file-note" />

    <div v-show="withoutFile" class="new-file-without">
      <label class="new-file-without__paper">
        <input type="checkbox" data-on-paper :checked="state.kind.value === 'paper'" :disabled="state.busy.value" @change="setKind(($event.target as HTMLInputElement).checked ? 'paper' : 'reference')">
        {{ t('addSource.onPaper') }}
      </label>
      <slot name="identifier" />
    </div>

    <div id="work-video-url-row" class="prks-field" :class="{ hidden: state.kind.value !== 'video' }">
      <label for="work-video-url">{{ t('createForms.source.videoUrl') }}</label>
      <input
        id="work-video-url"
        type="url"
        placeholder="https://vimeo.com/…"
        translate="no"
        autocomplete="off"
        aria-required="true"
        aria-describedby="work-video-url-error"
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
    </div>
  </section>
</template>

<style scoped>
.new-file-without { display: grid; gap: var(--space-sm); }
.new-file-without__paper {
  display: inline-flex;
  align-items: center;
  justify-self: start;
  gap: var(--space-xs);
  cursor: pointer;
}
.new-file-without__paper > input { width: 1rem; height: 1rem; margin: 0; accent-color: var(--accent); }
@media (max-width: 900px), (any-pointer: coarse) {
  .new-file-without__paper { min-height: 44px; }
}
.new-file-video-title { white-space: normal; overflow-wrap: anywhere; }
.new-file-video-picture {
  flex: none;
  width: 7rem;
  aspect-ratio: 16 / 9;
  object-fit: cover;
}
/* A page or a record sleeve is shown whole. */
.new-file-item-picture { width: 4.5rem; max-height: 6rem; aspect-ratio: auto; object-fit: contain; }
@media (max-width: 600px) {
  .new-file-video-picture:not(.new-file-item-picture) { width: 5rem; }
}
</style>
