<script setup lang="ts">
/** An e-book on the page of its source: the text, its contents, search, look and marks. */
import { useEventListener } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { formatters, t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import FileProblem from '../more-files/FileProblem.vue'
import { sayPlaceGone, shownText, type TextPlace } from '../places/open'
import type { SourcePlace } from '../places/place'
import WorkPdfAnnotationDrawer from '../work/WorkPdfAnnotationDrawer.vue'
import WorkPdfAnnotationPopup from '../work/WorkPdfAnnotationPopup.vue'
import { highlightMeanings } from '../work/highlight-meanings'
import BookLookMenu from './BookLookMenu.vue'
import BookPanel from './BookPanel.vue'
import BookSelectionMenu from './BookSelectionMenu.vue'
import { useBookOwner } from './handle'
import { bookLook } from './look'
import { useMarking } from './marking'
import type { Target } from './package'
import { pageNumberOf, placeOfPageNumber, type BookPlace } from './place'
import { useReading } from './reading'
import { useBookSearch, type Hit } from './search'
import { fontOf } from './styles'
import type { WorkBook } from './book'
import { copyIntoNote, fitsNote } from '../text-file/copy-into-note'
import { textTitle } from '../text-file/formats'
import { showMessage } from '../undo/undo'

const props = defineProps<{
  workId: string
  title: string
  file: WorkBook
  /** Where a followed link opens the book. */
  place?: SourcePlace | null
  /** What the search found in the book: the first of these that it holds is shown. */
  found?: readonly string[] | null
  /** A file beside the main one: it is only read. */
  further?: boolean
}>()

const { assetId } = props.file
const pane = ref<HTMLElement | null>(null)
const host = ref<HTMLElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const keysId = newDomId()
const { tabId } = useBookOwner()

const remembers = () => !props.further && window.prksGetPdfRememberLastPageEnabled?.() !== false
const placeOf = (place: TextPlace): BookPlace => ({ section: place.section - 1, at: place.at })
function first(starts: readonly number[]): BookPlace | null {
  if (props.place?.kind === 'text') return placeOf(props.place)
  const left = remembers() ? window.prksReadingPlaces?.open(assetId, props.file.left) : null
  return left ? placeOfPageNumber(starts, left.page) : null
}
const reading = useReading({ url: props.file.url, format: props.file.format, assetId }, host, first)
const { book, problem, opening, now, steps, chapterName } = reading
const search = useBookSearch()
type Panel = 'contents' | 'search' | 'highlights'
const panel = ref<Panel | null>(null)
const chosenHit = shallowRef<Hit | null>(null)
const marking = useMarking({ workId: props.workId, assetId, title: props.title, further: props.further }, reading, () => (panel.value === 'search' ? search.hits.value : []), () => chosenHit.value)
const { popup, selected, notice, editable, drawer, readOnly } = marking

// -- the place ----------------------------------------------------------------------------------

let turned = 0
/** The last place that is not saved yet. */
let unsaved: { page: number; at: number } | null = null
function saveNow(): void {
  window.clearTimeout(turned)
  if (unsaved) window.prksReadingPlaces?.save(assetId, { page: unsaved.page }, unsaved.at)
  unsaved = null
}
useEventListener(window, 'pagehide', saveNow)
let opened = false
watch(() => [reading.section.value?.number, now.at], () => {
  const place = reading.here()
  if (!place) return
  // The place where the book opens is not a turn of a page.
  if (!opened) {
    opened = true
    return
  }
  if (!remembers()) return
  window.clearTimeout(turned)
  unsaved = { page: pageNumberOf(reading.starts(), place), at: Date.now() }
  turned = window.setTimeout(saveNow, 600)
})
const isText = props.file.format !== 'epub'
const searchName = computed(() => t(isText ? 'book.searchText' : 'book.search'))
const downloadName = computed(() => t(isText ? 'book.downloadText' : 'book.download'))
const share = computed(() => formatters().number(now.share, { style: 'percent', maximumFractionDigits: 0 }))
const pageName = computed(() => (now.label ? t('places.page', { page: now.label }) : ''))
const where = computed(() => joinFacts([pageName.value || chapterName.value, share.value]))
const shortWhere = computed(() => pageName.value || share.value)
const nextName = computed(() => {
  const next = (reading.section.value?.number ?? 0) + 1
  return book.value?.contents.find(({ section }) => section === next)?.label ?? ''
})
const colors = window.prksReaderPageColor
const paper = ref(colors?.read() ?? 'white')
const stopColors = colors?.subscribe(() => { paper.value = colors.read() })

// -- the panel ----------------------------------------------------------------------------------

const panelId = newDomId()
const side = ref<InstanceType<typeof BookPanel> | null>(null)
let opener: HTMLElement | null = null
function show(next: Panel): void {
  if (panel.value === next) {
    if (next === 'search') void side.value?.focus()
    else close()
    return
  }
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  panel.value = next
  if (small()) marking.dropSelection()
}
function close(): void {
  panel.value = null
  const back = opener?.isConnected ? opener : null
  void nextTick(() => (back ?? pane.value?.querySelector<HTMLElement>('[data-book-text]'))?.focus({ preventScroll: true }))
}
/** On a small screen the panel stands over the text. */
const small = () => !!pane.value && pane.value.clientWidth <= 640
async function go(place: Target | BookPlace): Promise<void> {
  if (small()) close()
  await reading.jump(place)
}
/** False when the book has no such page. */
async function goToPage(name: string): Promise<boolean> {
  const place = await reading.printedPage(name)
  if (place) void go(place)
  return place !== null
}
async function showHit(hit: Hit): Promise<void> {
  chosenHit.value = hit
  if (small()) close()
  await reading.jump({ section: hit.section, at: hit.start })
}
function find(words: string): void {
  chosenHit.value = null
  if (book.value) void search.find(book.value, [words])
}

// -- the text -----------------------------------------------------------------------------------

/** Boxes of marked words in the stage; null when they are not on the screen. */
function boxOf(words: { readonly start: number; readonly end: number } | null) {
  void now.moves
  const view = reading.view.value
  const { value: area } = stage
  if (!words || !view || !area) return null
  const box = view.boxes(words.start, words.end).find((one) => one.bottom > 0 && one.top < area.clientHeight && one.right > 0 && one.left < area.clientWidth)
  return box ? { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` } : null
}
const wordsBox = computed(() => boxOf(selected.value))
const popupBox = computed(() => boxOf(marking.popupWords.value))
const wordsAnchor = ref<HTMLElement | null>(null)
const popupAnchor = ref<HTMLElement | null>(null)
const menu = ref<InstanceType<typeof BookSelectionMenu> | null>(null)
watch(wordsBox, () => menu.value?.place(), { flush: 'post' })

function onClick(event: MouseEvent): void {
  const path = event.composedPath()
  const link = path.find((one): one is HTMLAnchorElement => one instanceof HTMLAnchorElement)
  if (link) {
    const place = reading.section.value?.links.get(link)
    if (place) {
      event.preventDefault()
      void reading.jump(place)
    }
    return
  }
  if (!selected.value) marking.clicked(event.clientX, event.clientY)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && window.prksShortcutLetter?.(event) === 'f') {
    event.preventDefault()
    show('search')
    return
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault()
    reading.step(event.key === 'ArrowLeft' ? 'back' : 'forward')
    return
  }
  if (!plain || event.target !== host.value) return
  if (event.composedPath()[0] instanceof HTMLAnchorElement && event.key === 'Enter') return
  if (selected.value && /^[1-9]$/.test(event.key)) {
    const meaning = highlightMeanings.value[Number(event.key) - 1]
    if (meaning) void marking.highlight(meaning.id)
    return
  }
  if (event.key === 'Escape' && selected.value) return marking.dropSelection()
  // Shift with an arrow makes the marked words longer.
  if (event.shiftKey && event.key !== ' ') return
  const pages = bookLook.flow === 'pages'
  const run = {
    ' ': () => reading.move(event.shiftKey ? 'back' : 'forward'),
    PageDown: () => reading.move('forward'), PageUp: () => reading.move('back'),
    ArrowDown: () => reading.move('down'), ArrowUp: () => reading.move('up'),
    ArrowRight: () => pages && reading.move('forward'), ArrowLeft: () => pages && reading.move('back'),
    Home: () => reading.toEnd(false), End: () => reading.toEnd(true),
  }[event.key]
  if (!run) return
  event.preventDefault()
  run()
}

/** How often the reader touched or scrolled the text. */
let touches = 0
/** A swipe turns the page. */
let swipe: { x: number; y: number } | null = null
function onPointerDown(event: PointerEvent): void {
  touches += 1
  swipe = event.pointerType === 'touch' && bookLook.flow === 'pages' ? { x: event.clientX, y: event.clientY } : null
}
function onPointerUp(event: PointerEvent): void {
  if (!swipe || selected.value) return
  const across = event.clientX - swipe.x
  if (Math.abs(across) > 48 && Math.abs(across) > 2 * Math.abs(event.clientY - swipe.y)) reading.move(across < 0 ? 'forward' : 'back')
  swipe = null
}
function onWheel(event: WheelEvent): void {
  touches += 1
  if (bookLook.flow !== 'pages' || event.ctrlKey || !event.deltaY || performance.now() - wheeled < 250) return
  wheeled = performance.now()
  reading.move(event.deltaY > 0 ? 'forward' : 'back')
}
let wheeled = 0

const copying = ref(false)
async function toNote(): Promise<void> {
  const text = book.value?.text
  if (text === undefined || copying.value) return
  if (!fitsNote(text)) return showMessage(t('book.tooLongForNote'))
  copying.value = true
  try {
    await copyIntoNote(props.further ? textTitle(props.title) : props.title, text, tabId)
  } catch {
    showMessage(t('book.noteFailed'))
  } finally {
    copying.value = false
  }
}

/** The end of the text in a book that scrolls: a button leads on. */
async function goOn(): Promise<void> {
  reading.nextSection(1)
  await nextTick()
  reading.view.value?.scroller.focus({ preventScroll: true })
}

/** A place that somebody asked for while the book still opened. */
let wanted: TextPlace | null = null
async function showPlace(place: TextPlace): Promise<void> {
  if (!book.value) {
    wanted = place
    return
  }
  if (!book.value.sections[place.section - 1]) sayPlaceGone(place, t('book.noPart'))
  else await reading.jump(placeOf(place))
}
watch(book, () => { if (wanted) void showPlace(wanted) })
onMounted(async () => {
  if (!props.further) shownText(pane.value!, {
    place: () => {
      const here = reading.here()
      const place = here && { kind: 'text', section: here.section + 1, at: here.at } as const
      return place && { place, label: pageName.value || chapterName.value || t('book.part', { number: place.section }) }
    },
    show: (place) => void showPlace(place),
  })
  pane.value!.closest('.work-workspace')?.addEventListener('prks:work-pdf-reveal', closeSmall)
  await reading.open()
  if (props.place?.kind === 'text' && book.value && !book.value.sections[props.place.section - 1]) sayPlaceGone(props.place, t('book.noPart'))
  if (wanted || !props.found?.length || !book.value) return
  panel.value = 'search'
  const hit = await search.findFirst(book.value, props.found, () => reading.wishes() + touches)
  if (hit) {
    chosenHit.value = hit
    await reading.show({ section: hit.section, at: hit.start })
  }
})
/** A place in the text is asked for, and on a small screen the panel stands over it. */
function closeSmall(): void {
  if (small()) panel.value = null
}
onBeforeUnmount(() => {
  saveNow()
  stopColors?.()
  pane.value?.closest('.work-workspace')?.removeEventListener('prks:work-pdf-reveal', closeSmall)
})
</script>

<template>
  <div ref="pane" class="work-pdf-pane work-book" :class="`work-book--${paper}`" @keydown="onKeydown">
    <div class="work-book__bar" role="toolbar" :aria-label="isText ? t('book.textToolbar') : t('book.toolbar')">
      <span class="work-book__group">
        <PrksIconButton v-if="file.format !== 'txt'" :label="t('book.contents')" :title="t('book.contents')" :aria-expanded="panel === 'contents'" :aria-controls="panelId" :disabled="!book" data-book-contents @click="show('contents')"><PrksIcon name="table-of-contents" size="nav" /></PrksIconButton>
        <PrksIconButton :label="searchName" :title="searchName" aria-keyshortcuts="Control+F Meta+F" :aria-expanded="panel === 'search'" :aria-controls="panelId" :disabled="!book" data-book-search @click="show('search')"><PrksIcon name="search" size="nav" /></PrksIconButton>
        <PrksIconButton v-if="steps.back.length" :label="t('book.back')" :title="t('pdfViewer.backKeys')" data-book-back @click="reading.step('back')"><PrksIcon name="undo-2" size="nav" /></PrksIconButton>
      </span>
      <span class="work-book__title" dir="auto">{{ further ? '' : title }}</span>
      <span class="work-book__group work-book__where">
        <PrksIconButton :label="t('book.previous')" :title="t('book.previous')" :disabled="!book || (now.share === 0 && !reading.canMove(-1))" data-book-previous @click="reading.move('back')"><PrksIcon name="chevron-left" size="nav" /></PrksIconButton>
        <span class="work-book__now" dir="auto" data-book-now>{{ where }}</span>
        <span class="work-book__now work-book__now--short" aria-hidden="true">{{ shortWhere }}</span>
        <PrksIconButton :label="t('book.next')" :title="t('book.next')" :disabled="!book || (now.share >= 1 && !reading.canMove(1))" data-book-next @click="reading.move('forward')"><PrksIcon name="chevron-right" size="nav" /></PrksIconButton>
      </span>
      <span class="work-book__group">
        <PrksIconButton v-if="!further" :label="t('book.highlights')" :title="t('book.highlights')" :aria-expanded="panel === 'highlights'" :aria-controls="panelId" data-book-highlights @click="show('highlights')"><PrksIcon name="highlighter" size="nav" /></PrksIconButton>
        <PrksIconButton v-if="book?.text !== undefined && !readOnly" :label="t('book.copyIntoNote')" :title="t('book.copyIntoNote')" :disabled="copying" data-copy-into-note @click="toNote"><PrksIcon name="notebook-pen" size="nav" /></PrksIconButton>
        <BookLookMenu :lines="!!book?.lines" />
        <a v-if="!further" class="prks-icon-btn" :href="file.url" :download="`${title}.${file.format}`" :aria-label="downloadName" :title="downloadName" data-book-download><PrksIcon name="download" size="nav" /></a>
      </span>
    </div>
    <p v-if="book?.fixed" class="work-book__note">{{ t('book.fixed') }}</p>
    <div class="work-book__body">
      <div v-if="panel" :id="panelId" class="work-book__panel">
        <BookPanel
          v-if="book && panel !== 'highlights'" ref="side" :mode="panel" :book="book" :chapter="reading.chapter.value" :paged="reading.paged.value" :to-page="goToPage" :hits="search.hits.value"
          :searching="search.running.value" :found="search.words.value" :chosen="chosenHit" @go="go" @hit="showHit" @search="find" @close="close"
        />
        <WorkPdfAnnotationDrawer
          v-else-if="panel === 'highlights'" :state="drawer" :tab-id="tabId" :on-close="close"
          :on-jump="(id) => { closeSmall(); void marking.showHighlight(id) }" :on-edit="(id) => { closeSmall(); void marking.editFromList(id) }" :on-delete="marking.remove" :on-copy="marking.copyLink"
        />
      </div>
      <div ref="stage" class="work-book__stage" :aria-busy="opening ? 'true' : undefined">
        <div
          ref="host" class="work-book__text" tabindex="-1" data-book-text :data-lines="book?.lines && bookLook.lines ? '' : undefined" data-prks-role="pdf-viewer" :lang="book?.language || undefined" :aria-label="t('book.text', { title })" :aria-describedby="keysId"
          :style="{ '--book-size': `${bookLook.size}px`, '--book-width': String(bookLook.width), '--book-font': fontOf(bookLook.font) }"
          @click="onClick" @pointerdown="onPointerDown" @pointerup="onPointerUp" @wheel.passive="onWheel"
        >
          <div v-if="reading.canMove(1) && !opening && !problem" class="work-book__on">
            <PrksButton data-book-on @click="goOn">{{ nextName ? t('book.goOnTo', { name: nextName }) : t('book.goOn') }}</PrksButton>
          </div>
        </div>
        <p :id="keysId" class="prks-sr-only">{{ t('book.keys') }}</p>
        <p v-if="opening && !book" class="work-book__opening" role="status">{{ t('book.opening') }}</p>
        <FileProblem v-if="problem" class="work-book__problem" :message="problem.text()" :retry="problem.retry" data-book-problem @again="reading.open" />
        <div v-if="wordsBox" ref="wordsAnchor" class="work-book__anchor" :style="wordsBox"></div>
        <div v-if="popupBox" ref="popupAnchor" class="work-book__anchor" :style="popupBox"></div>
        <BookSelectionMenu
          v-if="wordsBox && !popup.open" ref="menu" :anchor="() => wordsAnchor" :editable="editable" :busy="marking.busy.value" :notice="notice"
          @highlight="marking.highlight" @passage="marking.savePassage" @project="marking.toProject" @copy="marking.copyWords" @follow="marking.follow" @close="marking.dropSelection"
        />
        <div data-prks-role="pdf-annotation-popup-host">
          <WorkPdfAnnotationPopup
            :state="popup" :tab-id="tabId" :anchor="() => popupAnchor" :boundary="() => stage" :on-draft="marking.onDraft" :on-save="marking.saveComment" :on-close="marking.closeComment"
            :on-meaning="marking.setMeaning" :on-delete="() => marking.remove(popup.annId)" :on-passage="() => marking.quote(popup.annId)"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.work-book.work-pdf-pane { display: flex; flex-direction: column; }
.work-book { --book-ink: #1f2933; --book-paper: #fff; --book-line: #cbd5e1; --book-link: #1d4ed8; --book-quiet: #52606d; }
.work-book--warm { --book-ink: #3b2f1e; --book-paper: #f8f0de; --book-line: #d6c7a5; --book-link: #7c3a00; --book-quiet: #6b5a3e; }
.work-book--dark { --book-ink: #e2e8f0; --book-paper: #16202e; --book-line: #475569; --book-link: #93c5fd; --book-quiet: #a3b1c6; }
.work-book__bar { display: flex; flex: none; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface); }
.work-book__group { display: inline-flex; flex: none; align-items: center; gap: var(--space-xs); }
.work-book__title { flex: 1 1 0; min-width: 0; overflow: hidden; font-size: var(--text-md); font-weight: var(--weight-semibold); text-overflow: ellipsis; white-space: nowrap; }
.work-book__where { flex: 0 1 auto; min-width: 0; color: var(--text-secondary); font-size: var(--text-sm); }
.work-book__now { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.work-book__note { flex: none; margin: 0; padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface); color: var(--text-secondary); font-size: var(--text-sm); }
.work-book__body { position: relative; display: flex; flex: 1 1 0; min-width: 0; min-height: 0; }
.work-book__panel { position: relative; flex: none; box-sizing: border-box; width: clamp(240px, 32%, 360px); min-height: 0; border-inline-end: 1px solid var(--border); background: var(--surface); color: var(--text-primary); }
.work-book__panel :deep(.pdf-annotation-drawer) { position: static; width: 100%; height: 100%; border: 0; }
.work-book__stage { position: relative; flex: 1 1 0; min-width: 0; min-height: 120px; overflow: hidden; }
.work-book__text { background: var(--book-paper); touch-action: pan-y pinch-zoom; }
.work-book__on { display: flex; justify-content: center; padding: 0 var(--space-md) var(--space-xl); }
.work-book__opening { position: absolute; inset: 0; display: grid; place-content: center; margin: 0; background: var(--book-paper); color: var(--book-ink); }
.work-book__problem { position: absolute; inset: 0; background: var(--surface); }
.work-book__anchor { position: absolute; pointer-events: none; }
.work-book__now--short { display: none; }
@container prks-pdf-pane (max-width: 440px) {
  .work-book__now { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
  .work-book__now--short { position: static; display: inline; width: auto; height: auto; clip-path: none; }
}
@container prks-pdf-pane (max-width: 640px) {
  .work-book__title { display: none; }
  .work-book__bar { gap: var(--space-xs); padding: var(--space-xs); }
  .work-book__where { flex: 1 1 0; justify-content: center; }
  .work-book__panel { position: absolute; z-index: var(--z-toolbar); inset: 0; width: 100%; border: 0; }
}
</style>
