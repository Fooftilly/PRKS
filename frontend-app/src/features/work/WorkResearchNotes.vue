<script setup lang="ts">
import PrksIconButton from '../../components/PrksIconButton.vue'
import { useMutationObserver, useResizeObserver } from '@vueuse/core'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import NoteExport from '../note-export/NoteExport.vue'
import type { NoteSource } from '../note-export/source'
import NoteTemplates from '../note-templates/NoteTemplates.vue'
import NotesLookMenu from './NotesLookMenu.vue'
import NotesPlaceMenu from './NotesPlaceMenu.vue'
import NotesOpening from './NotesOpening.vue'
import WorkPdfComments from './WorkPdfComments.vue'
import { commentMargin, setWorkNotesView, workNotesView } from './comment-margin'
import WorkNotesFind from './WorkNotesFind.vue'
import type { NoteEditor } from './note-find'
import type { NotesOpeningState, NoteTemplateSource } from './research-note-session'
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type ShallowRef } from 'vue'
import EditorRecoveryNotice from '../editor-recovery/EditorRecoveryNotice.vue'
import type { RecoveryNoticeView } from '../editor-recovery/types'
import { notesLook } from './notes-look'
import { pasteIntoNote } from './note-paste'
import { pastePictures, picturesIn, type PictureEditor, type PictureMessage } from './picture-paste'
import { useNotesViewport } from './notes-viewport'
import { placeLabel, placeMarkup } from '../places/place'
import { spaceBefore } from './note-space'

const props = defineProps<{
  currentEditor: () => NoteEditor | null
  noteForDocument: () => NoteSource | null
  opening: NotesOpeningState
  templates?: NoteTemplateSource
  editorRegionId: string
  tabId?: string
  /** A free Note: the pane is the page, so it does not close. */
  freeNote?: boolean
  /** Unsaved drafts left for review and the unprotected warning (#466). */
  recovery?: ShallowRef<RecoveryNoticeView | null> | null
}>()

const emit = defineEmits<{
  reviewRecovery: [opener: HTMLElement | null]
}>()

const recoveryView = computed(() => (props.recovery ? props.recovery.value : null))

const pane = ref<HTMLElement | null>(null)
const { frame, focusEditor, schedule, dismiss } = useNotesViewport(pane)

const finding = shallowRef<NoteEditor | null>(null)
const browseFirst = ref(false)
let findPointer = ''
function toggleFind(event: MouseEvent) {
  // A finger or pen opens on the outline, so no keyboard covers it. A mouse on a touch laptop types.
  browseFirst.value = event.detail > 0 && (findPointer === 'touch' || findPointer === 'pen')
  findPointer = ''
  findStart.value = 'field'
  findTexts.value = []
  finding.value = finding.value ? null : props.currentEditor()
}
// Ctrl/Cmd+Shift+V pastes plain text. Not every browser hides the formatted text then.
let plainPaste = false
function pasteKey(event: KeyboardEvent) {
  plainPaste = event.type === 'keydown' && event.shiftKey && (event.ctrlKey || event.metaKey) && window.prksShortcutLetter?.(event) === 'v'
}
function paste(event: ClipboardEvent) {
  const plain = plainPaste
  plainPaste = false
  const cm = event.target instanceof Element
    ? event.target.closest<HTMLElement & { CodeMirror?: PictureEditor }>('.CodeMirror')?.CodeMirror : undefined
  if (plain || !cm) return
  const pictures = cm.isReadOnly() ? [] : picturesIn(event.clipboardData)
  if (!pictures.length && !pasteIntoNote(cm, event.clipboardData)) return
  event.preventDefault()
  event.stopPropagation()
  if (pictures.length) void addPictures(cm, pictures)
}
const editorName = computed(() => props.freeNote ? t('notes.detail.text') : t('work.surface.researchNotes'))
const pictureMessage = shallowRef<PictureMessage | null>(null)
let gone = false
async function addPictures(cm: PictureEditor, files: File[], before = '') {
  pictureMessage.value = null
  const message = await pastePictures(cm, files, () => (props.currentEditor()?.codemirror as unknown) === cm, before)
  if (!gone) pictureMessage.value = message
  else if (message) void window.prksAlertMessage?.(message.text, editorName.value)
}
/** A picture of the video beside the notes, under the link to its time. */
function insertPicture({ workId, picture, at }: { workId: string; picture: File; at: number }) {
  const cm = props.currentEditor()?.codemirror as unknown as PictureEditor | undefined
  if (!cm) return
  const place = { kind: 'time', from: at } as const
  void addPictures(cm, [picture], `${spaceBefore(cm)}${placeMarkup(workId, place, placeLabel(place))}\n`)
}
const findStart = ref<'field' | 'outline' | 'text'>('field')
/** What the search found, when the file was opened from its results. */
const findTexts = shallowRef<readonly string[]>([])

async function openFind(start: 'field' | 'outline' | 'text', texts: readonly string[] = []): Promise<boolean> {
  const editor = props.opening.phase === 'ready' ? props.currentEditor() : null
  if (!editor) return false
  if (finding.value) {
    finding.value = null
    await nextTick()
  }
  findStart.value = start
  findTexts.value = texts
  browseFirst.value = false
  finding.value = editor
  await nextTick()
  return true
}

const onMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

/** Ctrl/Cmd+F finds in the notes, a second one leaves the key to the browser. Beside the comments it finds in the PDF. Ctrl+H (⌥⌘F on a Mac) replaces. */
async function findKeys(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || event.shiftKey || !(onMac ? event.metaKey : event.ctrlKey)) return
  const letter = window.prksShortcutLetter?.(event)
  if (comments.value) {
    if (letter !== 'f' || event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    margin.viewer?.openSearch()
    return
  }
  if (collapsed() || props.opening.phase !== 'ready') return
  const inFind = event.target instanceof Element && !!event.target.closest('[data-notes-find]')
  if (letter === 'f' && !event.altKey) {
    if (inFind && findStart.value !== 'outline') return
    event.preventDefault()
    event.stopPropagation()
    await openFind('text')
  } else if (onMac ? letter === 'f' && event.altKey : letter === 'h' && !event.altKey) {
    event.preventDefault()
    event.stopPropagation()
    if (!inFind || findStart.value === 'outline') await openFind('text')
    await findView.value?.toggleReplace()
  }
}

function paneKey(event: KeyboardEvent) {
  pasteKey(event)
  void findKeys(event)
}

function openOutline(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('.prks-notes-outline')) void openFind('outline')
}

const collapsed = () => !!pane.value?.closest('.work-workspace--notes-collapsed')
const findLabel = computed(() => finding.value ? t('work.notes.closeFind') : t('work.notes.find'))

const hasPdf = ref(false)
const writing = ref(false)
const writingLabel = computed(() => writing.value ? t('work.surface.restorePdf') : t('work.surface.notesOnly'))
const field = ref<HTMLTextAreaElement | null>(null)
const notesEditorId = computed(() => `${props.editorRegionId}-field`)

interface NotesCodeMirror {
  refresh(): void
  getScrollInfo(): { top: number; clientHeight: number }
  cursorCoords(where: null, mode: 'local'): { top: number; bottom: number }
  scrollIntoView(what: null, margin?: number): void
  lineAtHeight(height: number, mode: 'local'): number
  heightAtLine(line: number, mode: 'local'): number
  scrollTo(x: number | null, y: number): void
  changeGeneration(): number
  getCursor(): { line: number; ch: number }
  hasFocus(): boolean
  on(event: 'change', listener: () => void): void
  off(event: 'change', listener: () => void): void
}

function caretInView(cm: NotesCodeMirror): boolean {
  const { top, clientHeight } = cm.getScrollInfo()
  const caret = cm.cursorCoords(null, 'local')
  return caret.bottom > top && caret.top < top + clientHeight
}

function notesCodeMirror(): NotesCodeMirror | null {
  const wrap = field.value?.closest('.work-notes-editor-wrap')
  return wrap?.querySelector<HTMLElement & { CodeMirror?: NotesCodeMirror }>('.CodeMirror')?.CodeMirror ?? null
}

// Rewrapping moves every line, so keep the top visible line where it was, at the same
// fraction of its height. The workspace size does not change when the editor covers
// the PDF, so its resize observer cannot refresh CodeMirror's line widths.
interface NotesAnchor { line: number; fraction: number }
let anchor: NotesAnchor | null = null
let caretShown = false
// The browser clamps a scroll the other layout cannot reach, such as the end of a note
// that fits, and a wider layout can reveal a caret the reader left off screen. Until the
// reader scrolls, edits or moves the caret, the view they left stays the one to keep.
interface NotesView { anchor: NotesAnchor; caretShown: boolean; top: number; generation: number; caret: string }
let placed: NotesView | null = null
function caretKey(cm: NotesCodeMirror): string {
  const { line, ch } = cm.getCursor()
  return `${line}:${ch}`
}
watch(writing, () => {
  const cm = notesCodeMirror()
  if (!cm) return
  const top = cm.getScrollInfo().top
  if (placed && placed.top === top && placed.generation === cm.changeGeneration() && placed.caret === caretKey(cm)) {
    anchor = placed.anchor
    caretShown = placed.caretShown
    return
  }
  caretShown = caretInView(cm)
  const line = cm.lineAtHeight(top, 'local')
  const start = cm.heightAtLine(line, 'local')
  const height = cm.heightAtLine(line + 1, 'local') - start
  anchor = { line, fraction: height > 0 ? (top - start) / height : 0 }
}, { flush: 'pre' })
watch(writing, () => {
  const cm = notesCodeMirror()
  const kept = anchor
  anchor = null
  if (!cm) return
  cm.refresh()
  if (!kept) return
  // A refresh leaves estimated heights. Scrolling measures the lines it renders above
  // the anchor and moves it, so scroll again until the anchor stays put.
  for (let pass = 0; pass < 3; pass += 1) {
    const start = cm.heightAtLine(kept.line, 'local')
    const height = cm.heightAtLine(kept.line + 1, 'local') - start
    // scrollTop is whole pixels: rounding down would land on the line above.
    const target = Math.ceil(start + kept.fraction * height)
    if (pass > 0 && cm.getScrollInfo().top === target) break
    cm.scrollTo(null, target)
  }
  // The anchor is the top line; the reader editing lower down must keep the caret in view.
  if (caretShown && !caretInView(cm)) cm.scrollIntoView(null)
  placed = { anchor: kept, caretShown, top: cm.getScrollInfo().top, generation: cm.changeGeneration(), caret: caretKey(cm) }
}, { flush: 'post' })
const placeMenu = ref<InstanceType<typeof NotesPlaceMenu> | null>(null)
const findView = ref<InstanceType<typeof WorkNotesFind> | null>(null)
function fitEditor() {
  const cm = notesCodeMirror()
  if (!cm) return
  cm.refresh()
  // While Find shows a match, the match owns the scroll, not the caret.
  // Away from the editor the reading position stays, as Find restores it on close.
  if (findView.value?.center() || !frame.value || !cm.hasFocus()) return
  // A margin larger than the room left around the caret line would push the caret out instead.
  const caret = cm.cursorCoords(null, 'local')
  cm.scrollIntoView(null, Math.max(0, Math.min(16, (cm.getScrollInfo().clientHeight - (caret.bottom - caret.top)) / 2)))
}
// The mobile keyboard changes the frame, not the workspace size.
watch(() => frame.value?.height, fitEditor, { flush: 'post' })
// A notice or the Find panel above the editor resizes it inside an unchanged frame.
const editorWrap = ref<HTMLElement | null>(null)
useResizeObserver(computed(() => frame.value || finding.value ? editorWrap.value : null), fitEditor)

// Markdown Preview scrolls on its own, so it keeps the text position at its top the same
// way. Single line breaks, list items and sublists all rewrap differently, so the anchor is
// the character at the top left, with the distance from the viewport top to its line.
interface PreviewAnchor { node: Node; offset: number; delta: number }
let previewAnchor: PreviewAnchor | null = null
let previewPlaced: { anchor: PreviewAnchor; top: number; generation: number | undefined } | null = null
function notesPreview(): HTMLElement | null {
  const wrap = field.value?.closest('.work-notes-editor-wrap')
  return wrap?.querySelector<HTMLElement>('.editor-preview-active, .editor-preview-active-side') ?? null
}
function viewTop(preview: HTMLElement): number {
  return preview.getBoundingClientRect().top + preview.clientTop
}
function caretAt(preview: HTMLElement, x: number, y: number): { node: Node; offset: number } | null {
  const caret = document.caretPositionFromPoint?.(x, y)
  const range = caret ? null : document.caretRangeFromPoint?.(x, y)
  const node = caret ? caret.offsetNode : range?.startContainer
  const offset = caret ? caret.offset : range?.startOffset ?? 0
  return node && preview.contains(node) ? { node, offset } : null
}
function positionElement(node: Node, offset: number): Element | null {
  const target = node.childNodes[offset] ?? node
  return target instanceof Element ? target : target.parentElement
}
function lineTop(node: Node, offset: number): number | null {
  if (node instanceof Text) {
    const range = document.createRange()
    range.setStart(node, Math.min(offset, node.length))
    range.setEnd(node, Math.min(offset + 1, node.length))
    return range.getClientRects()[0]?.top ?? null
  }
  return positionElement(node, offset)?.getBoundingClientRect().top ?? null
}
// Probe across the width: table cells side by side put different lines under the left edge.
const PROBES = 8
function topPosition(preview: HTMLElement): PreviewAnchor | null {
  const box = preview.getBoundingClientRect()
  const style = getComputedStyle(preview)
  const left = box.left + preview.clientLeft + parseFloat(style.paddingLeft)
  const width = preview.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const top = viewTop(preview)
  const found: PreviewAnchor[] = []
  for (let probe = 0; probe < PROBES; probe += 1) {
    const at = caretAt(preview, left + 1 + (width - 2) * probe / PROBES, top + 1)
    // A probe between blocks lands on the preview itself, whose top is no line.
    const line = at && !(at.node instanceof Text) && positionElement(at.node, at.offset) === preview ? null
      : at && lineTop(at.node, at.offset)
    if (at && line != null) found.push({ ...at, delta: line - top })
  }
  const nearest = (list: PreviewAnchor[]): PreviewAnchor | null =>
    list.reduce<PreviewAnchor | null>((best, at) => (!best || Math.abs(at.delta) < Math.abs(best.delta) ? at : best), null)
  const best = nearest(found)
  const row = best && positionElement(best.node, best.offset)?.closest('tr')
  if (!best || !row?.parentNode) return best
  // Cells rewrap to different heights and centre their content. A row read from its opening
  // keeps the row's top; a row read midway keeps the text of a cell that crosses the top edge.
  const line = top + best.delta
  const crossing = Array.from(row.cells).filter((cell) => {
    const range = document.createRange()
    range.selectNodeContents(cell)
    return range.getClientRects().length > 0 && range.getBoundingClientRect().top < line - 1
  })
  if (!crossing.length) {
    const offset = Array.prototype.indexOf.call(row.parentNode.childNodes, row)
    return { node: row.parentNode, offset, delta: row.getBoundingClientRect().top - top }
  }
  const inCell = nearest(found.filter((at) => crossing.some((cell) => cell.contains(at.node))))
  if (!inCell) return best
  // A probe can land words into the line, and those words can wrap onto a later line.
  const cell = crossing.find((candidate) => candidate.contains(inCell.node)) as HTMLTableCellElement
  const cellStyle = getComputedStyle(cell)
  const cellLeft = cell.getBoundingClientRect().left + cell.clientLeft + parseFloat(cellStyle.paddingLeft)
  const start = caretAt(preview, cellLeft + 1, top + 1)
  const startLine = start && cell.contains(start.node) ? lineTop(start.node, start.offset) : null
  return start && startLine != null && Math.abs(startLine - top - inCell.delta) < 1
    ? { ...start, delta: startLine - top }
    : inCell
}
watch([writing, notesLook], () => {
  previewAnchor = null
  const preview = notesPreview()
  if (!preview) return
  if (previewPlaced && previewPlaced.top === preview.scrollTop && preview.contains(previewPlaced.anchor.node) &&
    previewPlaced.generation === notesCodeMirror()?.changeGeneration()) {
    previewAnchor = previewPlaced.anchor
    return
  }
  previewAnchor = topPosition(preview)
}, { flush: 'pre' })
watch([writing, notesLook], () => {
  const kept = previewAnchor
  previewAnchor = null
  const preview = notesPreview()
  const top = kept && preview?.contains(kept.node) ? lineTop(kept.node, kept.offset) : null
  if (!kept || !preview || top == null) return
  preview.scrollTop = Math.ceil(preview.scrollTop + top - viewTop(preview) - kept.delta)
  previewPlaced = { anchor: kept, top: preview.scrollTop, generation: notesCodeMirror()?.changeGeneration() }
}, { flush: 'post' })

// A jump into the PDF of this pane, such as a Passage or a [[pdf:…]] link, shows the PDF.
function revealPdf(event: Event): void {
  if (!writing.value) return
  writing.value = false
  ;(event as CustomEvent<{ shown: Promise<void> | null }>).detail.shown = nextTick()
}
const workspace = shallowRef<HTMLElement | null>(null)

/* A quote that found no cursor stands at the end of the note until the next change of the text. */
const atEnd = ref(false)
function tellAtEnd(): void {
  const cm = notesCodeMirror()
  if (!cm) return
  const settle = () => {
    atEnd.value = false
    cm.off('change', settle)
  }
  atEnd.value = true
  cm.on('change', settle)
}

// The comments need the pages at their side: a drawer over them has no lines to draw.
const beside = ref(false)
function readSide(): void {
  const classes = workspace.value?.classList
  beside.value = !!classes?.contains('work-workspace--side') && !classes.contains('work-workspace--notes-collapsed')
}
useMutationObserver(workspace, readSide, { attributes: true, attributeFilter: ['class'] })
const margin = commentMargin(props.tabId ?? '')
const besidePdf = computed(() => hasPdf.value && beside.value && !writing.value)
const mayShowComments = computed(() => besidePdf.value && !!margin.viewer)
// A jump into the note of this file shows the notes here. The choice for other files stays.
const showNotes = ref(false)
const comments = computed(() => mayShowComments.value && workNotesView.value === 'comments' && !showNotes.value)
const onThisPage = computed(() => margin.comments.filter(({ comment, page }) => comment && page === margin.currentPage).length)
function revealNotes(): void {
  showNotes.value = true
}
function switchView(): void {
  finding.value = null
  const next = comments.value ? 'notes' : 'comments'
  showNotes.value = false
  setWorkNotesView(next)
}
// The editor could not measure its lines while it was hidden.
watch(comments, (shown) => {
  if (shown) finding.value = null
  else fitEditor()
}, { flush: 'post' })

onMounted(() => {
  workspace.value = field.value?.closest<HTMLElement>('.work-workspace') ?? null
  hasPdf.value = !!workspace.value?.querySelector('[data-prks-role="pdf-viewer"]')
  readSide()
  workspace.value?.addEventListener('prks:work-pdf-reveal', revealPdf)
  workspace.value?.addEventListener('prks:work-notes-reveal', revealNotes)
  workspace.value?.addEventListener('prks:work-notes-at-end', tellAtEnd)
})

onBeforeUnmount(() => {
  gone = true
  workspace.value?.removeEventListener('prks:work-pdf-reveal', revealPdf)
  workspace.value?.removeEventListener('prks:work-notes-reveal', revealNotes)
  workspace.value?.removeEventListener('prks:work-notes-at-end', tellAtEnd)
})
</script>

<template>
  <div
    ref="pane"
    class="work-notes-pane"
    :data-notes-keyboard="frame ? '' : undefined"
    :data-comments="comments || undefined"
    :data-notes-font="notesLook.font"
    :data-notes-size="notesLook.size"
    :data-notes-width="notesLook.width"
    :style="frame ? { '--notes-top': frame.top + 'px', '--notes-height': frame.height + 'px' } : undefined"
    @focusin="focusEditor"
    @keydown.capture="paneKey"
    @paste.capture="paste"
    @click="openOutline"
    @prks-insert-place="placeMenu?.open($event.detail)"
    @prks-insert-picture="insertPicture($event.detail)"
    @prks-find="openFind('field', $event.detail)"
    @focusout="schedule"
  >
    <div class="work-notes-pane-header">
      <h2 class="work-notes-title">
        <label v-show="!comments" :for="notesEditorId">{{ editorName }}</label>
        <template v-if="comments">
          {{ t('work.comments.title') }}
          <span v-if="onThisPage" class="work-notes-title__count">{{ t('work.comments.onPage', { count: onThisPage }) }}</span>
        </template>
      </h2>
      <div class="work-notes-pane-header-actions">
        <PrksButton
          v-if="besidePdf"
          variant="ghost"
          size="sm"
          :disabled="!mayShowComments"
          data-prks-role="work-notes-view"
          @click="switchView"
        >{{ comments ? t('work.comments.toNotes') : t('work.comments.title') }}</PrksButton>
        <PrksIconButton
          v-show="!comments"
          variant="ghost"
          data-notes-find-open
          :disabled="opening.phase !== 'ready'"
          :label="findLabel"
          :title="findLabel"
          :aria-expanded="!!finding"
          @pointerdown="findPointer = $event.pointerType"
          @click="toggleFind"
        >
          <PrksIcon :name="finding ? 'x' : 'search'" size="nav" />
        </PrksIconButton>
        <button
          v-if="frame"
          type="button"
          class="work-notes-toggle-btn work-notes-dismiss"
          :aria-label="t('work.surface.hideKeyboard')"
          :title="t('work.surface.hideKeyboard')"
          @mousedown.prevent
          @click="dismiss"
        >
          <PrksIcon name="keyboard-off" size="nav" />
          <span class="work-notes-toggle-btn__label">{{ t('work.surface.hideKeyboard') }}</span>
        </button>
        <button
          v-show="!frame && !comments"
          v-if="hasPdf"
          type="button"
          class="work-notes-toggle-btn work-notes-focus"
          data-prks-role="work-notes-focus"
          :aria-label="writingLabel"
          :title="writingLabel"
          :data-writing="writing"
          @click="writing = !writing"
        >
          <PrksIcon :name="writing ? 'minimize-2' : 'maximize-2'" size="nav" />
          <span class="work-notes-toggle-btn__label">{{ writingLabel }}</span>
        </button>
        <button
          v-if="!freeNote"
          type="button"
          class="work-notes-toggle-btn"
          data-prks-role="work-notes-collapse-btn"
          @click="writing = false; finding = null; dismiss()"
          aria-expanded="true"
          :aria-controls="editorRegionId"
          :aria-label="t('work.surface.collapse')"
          :title="t('work.surface.collapseTitle')"
        >
          <span class="work-notes-toggle-btn__icon" aria-hidden="true">
            <svg class="work-notes-toggle-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.65" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="6.5 13 12 19 17.5 13" />
              <polyline points="6.5 6 12 12 17.5 6" />
            </svg>
          </span>
        </button>
        <div data-prks-role="annotation-sync-status" class="work-annotation-sync-status work-annotation-sync-status--hidden" aria-live="polite"></div>
        <div data-prks-role="editor-status" class="work-editor-status" role="status" aria-atomic="true"></div>
      </div>
    </div>
    <EditorRecoveryNotice
      :view="recoveryView"
      :subject="freeNote ? 'note' : 'researchNotes'"
      @review="(opener) => emit('reviewRecovery', opener)"
    />
    <PrksInlineMessage v-if="atEnd && !comments" status class="work-notes-at-end" data-prks-role="notes-at-end">
      {{ t('highlights.panel.atEnd') }}
    </PrksInlineMessage>
    <div v-if="pictureMessage" class="notes-picture-message">
      <PrksInlineMessage :tone="pictureMessage.tone" status>{{ pictureMessage.text }}</PrksInlineMessage>
      <PrksIconButton variant="ghost" :label="t('common.action.close')" @click="pictureMessage = null">
        <PrksIcon name="x" size="nav" />
      </PrksIconButton>
    </div>
    <WorkNotesFind v-if="finding" ref="findView" :editor="finding" :start="findStart" :browse-first="browseFirst" :texts="findTexts" @close="finding = null" />
    <WorkPdfComments v-if="comments" :margin="margin" :tab-id="tabId ?? ''" />
    <div v-show="!comments" ref="editorWrap" class="work-notes-editor-wrap" data-prks-role="work-notes-editor-region" :id="editorRegionId">
      <NotesOpening v-if="opening.phase !== 'ready'" :state="opening" :label="editorName" />
      <textarea
        v-show="opening.phase !== 'failed'"
        ref="field"
        :class="{ 'work-notes-waiting-field': opening.phase === 'opening' }"
        :readonly="opening.phase !== 'ready'"
        :aria-busy="opening.phase === 'opening' || undefined"
        :id="notesEditorId"
        data-prks-role="research-notes-editor"
      ></textarea>
    </div>
    <NotesLookMenu v-show="!comments" />
    <NotesPlaceMenu ref="placeMenu" :current-editor="currentEditor" />
    <NoteExport v-show="!comments" :source="noteForDocument" />
    <NoteTemplates v-if="templates" v-show="!comments" :source="templates" :editor="opening.editor ?? null" :free-note="freeNote" />
  </div>
</template>

<style scoped>
/* The lines of the comments cross the split handle, which stands above this pane. */
.document-view--work .work-workspace .work-notes-pane[data-comments] {
  z-index: 5;
  overflow: visible;
}
.work-notes-title__count {
  margin-left: var(--space-xs);
  color: var(--text-secondary);
  font-weight: var(--weight-normal);
}
/* A click or Tab waits in the empty read-only field: keys typed there are neither text nor shortcuts. */
.work-notes-editor-wrap:has(> .work-notes-waiting-field) { position: relative; }
.work-notes-waiting-field {
  position: absolute;
  inset: 0;
  border: 0;
  resize: none;
  background: transparent;
  caret-color: transparent;
}
.work-notes-at-end { margin: var(--space-xs) var(--space-sm); }
.work-notes-waiting-field:focus-visible { outline-offset: -2px; }
.work-workspace--notes-collapsed [data-notes-find-open],
.work-workspace--notes-collapsed [data-notes-find] { display: none; }
.work-notes-pane-header button:focus-visible { outline-offset: -2px; }
.work-notes-pane-header { container: notes-header / inline-size; }
/* No room for a word beside the title. */
@container notes-header (max-width: 340px) {
  .work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header button[data-prks-role="work-notes-view"] {
    grid-area: 2 / 1 / auto / -1;
    justify-self: end;
  }
}
.document-view--work .work-notes-pane:has([data-note-outline]) .work-notes-editor-wrap { display: none; }
.document-view--work .work-notes-pane:has([data-notes-find]) :deep(.editor-toolbar) { display: none; }
.document-view--work .work-notes-pane :deep(:is(.CodeMirror, .editor-preview) .notes-find-hit) {
  color: var(--text-primary);
  background: var(--surface-selected);
  font-weight: var(--weight-semibold);
}
.notes-picture-message {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
  padding-inline: var(--space-md) var(--space-sm);
  border-bottom: 1px solid var(--border);
}
.work-workspace--notes-collapsed .notes-picture-message { display: none; }
.document-view--work .work-notes-pane :deep(.notes-picture-wait) {
  padding: 0 var(--space-xs);
  color: var(--text-secondary);
  background: var(--surface-selected);
  font-size: var(--text-sm);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header button {
    width: 44px;
    height: 44px;
  }
  /* The larger buttons leave no room for a word beside the title. */
  .work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header button[data-prks-role="work-notes-view"] {
    grid-area: 2 / 1 / auto / -1;
    justify-self: end;
    width: auto;
  }
}
</style>
