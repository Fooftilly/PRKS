/** The marks on the text of a book: the marked words, highlights with their comments, and Passages. */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { t } from '../../i18n'
import { newRequestId } from '../../api/request-id'
import { useConnected } from '../../components/use-connected'
import { useDetailEditLeave } from '../detail-edit-leave'
import { readOnly } from '../library-role/role'
import { excerpt } from '../passages/model'
import { meaningById, type NamedMeaning } from '../work/highlight-meanings'
import type { WorkPdfAnnotationDrawerItem } from '../work/pdf-adapter'
import type { AnnotationDrawerView } from '../work/WorkPdfAnnotationDrawer.vue'
import type { AnnotationPopupView } from '../work/WorkPdfAnnotationPopup.vue'
import type { BookHandle } from './handle'
import { useBookOwner } from './handle'
import { noHighlights, storedHighlight, useHighlights, type BookHighlight } from './highlights'
import { findMarked, type MarkedText } from './marks'
import { colorName } from './painting'
import { placeInText, useBookPassages } from './passages'
import type { Reading } from './reading'
import { readable, trimmed } from './section'
import type { Hit } from './search'
import type { MarkOnText } from './view'

interface Words { readonly start: number; readonly end: number }

export function useMarking(props: { readonly workId: string; readonly assetId: string; readonly title: string; readonly further?: boolean }, reading: Reading, hits: () => readonly Hit[], chosenHit: () => Hit | null) {
  const { workId, assetId } = props
  const { owner, generation, shown: isShown } = useBookOwner()
  const highlights = props.further ? noHighlights() : useHighlights(workId, assetId)
  const passages = useBookPassages(workId, assetId, reading, !props.further)
  const connected = useConnected(() => {
    void highlights.read()
    void passages.readDocument()
  })
  const editable = computed(() => !readOnly.value && highlights.known.value)
  /** The words that a link, a hit or a row of the list showed last. */
  const shownWords = shallowRef<{ readonly section: number } & Words | null>(null)

  // -- on the text ------------------------------------------------------------------------------

  const inSection = <T extends MarkedText>(marks: readonly T[], sectionOf: (mark: T) => number) => {
    const { value: section } = reading.section
    return section ? marks.flatMap((mark) => {
      const place = sectionOf(mark) === section.number ? findMarked(section, mark) : null
      return place ? [{ mark, ...place }] : []
    }) : []
  }
  const highlightsHere = computed(() => inSection(highlights.list.value, ({ section }) => section))
  const passagesHere = computed(() => inSection(passages.marks.value, ({ pageIndex }) => pageIndex))
  const painted = computed((): MarkOnText[] => {
    const number = reading.section.value?.number
    const hit = chosenHit()
    const words = shownWords.value
    return [
      ...highlightsHere.value.flatMap(({ mark, start, end }) => [
        { name: colorName(mark.color), start, end }, ...(mark.comment ? [{ name: 'comment', start, end }] : []),
      ]),
      ...passagesHere.value.map(({ start, end }) => ({ name: 'passage', start, end })),
      ...hits().filter((one) => one.section === number && one !== hit).map(({ start, end }) => ({ name: 'found', start, end })),
      ...[hit, words].flatMap((one) => (one && one.section === number ? [{ name: 'chosen', start: one.start, end: one.end }] : [])),
    ]
  })
  watch([painted, reading.section], () => reading.view.value?.mark(painted.value), { flush: 'post' })

  // -- marked words -----------------------------------------------------------------------------

  const selected = shallowRef<Words | null>(null)
  const notice = shallowRef<PassageNotice | null>(null)
  const busy = ref(false)
  let pressed = false
  function readSelection(): void {
    if (pressed) return
    const { value: section } = reading.section
    const words = reading.view.value?.selection()
    const place = words && section ? trimmed(section.text, words.start, words.end) : null
    if (place?.start === selected.value?.start && place?.end === selected.value?.end) return
    selected.value = place
    notice.value = null
  }
  const onDown = () => { pressed = true }
  const onUp = () => {
    pressed = false
    // The browser moves the selection after the event of the pointer.
    window.setTimeout(readSelection)
  }
  onMounted(() => {
    document.addEventListener('selectionchange', readSelection)
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('pointerup', onUp, true)
    document.addEventListener('pointercancel', onUp, true)
  })
  function dropSelection(): void {
    document.getSelection()?.removeAllRanges()
    selected.value = null
    notice.value = null
  }
  watch(reading.section, () => {
    selected.value = null
    notice.value = null
  })

  const notKept = () => {
    if (isShown()) void window.prksAlertDialog?.({ title: t('book.notSavedTitle'), message: t('book.notSaved') })
  }
  async function highlight(meaningId: string): Promise<void> {
    const { value: words } = selected
    const meaning = meaningById(meaningId)
    const place = words && placeInText(reading, words.start, words.end)
    if (!place || !meaning || busy.value || !editable.value) return
    window.prksHighlightMeanings?.choose(meaningId)
    busy.value = true
    try {
      const id = newRequestId()
      await highlights.write(id, storedHighlight(id, { ...place, color: meaning.color, meaning: meaning.id }))
      // The user can have marked other words meanwhile, also in another pane.
      if (selected.value === words) dropSelection()
    } catch {
      notKept()
    } finally {
      busy.value = false
    }
  }
  async function savePassage(): Promise<void> {
    const { value: words } = selected
    if (!words || busy.value || !editable.value) return
    busy.value = true
    const answer = await passages.save(owner, handle, words.start, words.end, isShown)
    busy.value = false
    if (selected.value === words) notice.value = answer
  }
  async function toProject(): Promise<void> {
    const { value: words } = selected
    if (!words || busy.value || !editable.value) return
    busy.value = true
    await passages.toProject(props.title, words.start, words.end, isShown)
    busy.value = false
  }
  async function follow(action: PassageNotice['actions'][number]): Promise<void> {
    const { value: words } = selected
    busy.value = true
    const next = await Promise.resolve().then(action.run).catch(() => null)
    busy.value = false
    if (next && selected.value === words) notice.value = next
  }
  function copyWords(): void {
    const { value: words } = selected
    const { value: section } = reading.section
    if (words && section) void window.prksCopyTextToClipboard?.(readable(section, words.start, words.end)).catch(() => {})
  }

  // -- the comment of a highlight ---------------------------------------------------------------

  const popup = reactive<AnnotationPopupView>({
    open: false, annId: '', epoch: 0, comment: '', meta: '', pageIndex: null, generation, deletable: false, quotable: false, highlight: null,
  })
  let draft = ''
  /** What the open box was filled from: another device can change the highlight while the user types. */
  let base: ReturnType<typeof highlights.baseOf> = null
  const leave = useDetailEditLeave(null, () => popup.open && draft.trim() !== popup.comment.trim(), () => t('work.annotations.discardBody'))
  function onDraft(text: string): void {
    draft = text
    leave.sync()
  }
  const partOf = ({ chapter, section }: BookHighlight) => chapter || t('book.part', { number: section + 1 })
  async function openComment(id: string): Promise<void> {
    if (popup.open && (popup.annId === id || !await leave.confirmDiscard())) return
    const one = highlights.byId(id)
    if (!one) return
    popup.epoch += 1
    popup.annId = id
    popup.pageIndex = one.section
    popup.deletable = !readOnly.value
    popup.quotable = !readOnly.value
    popup.open = true
    start(one)
  }
  function start(one: BookHighlight): void {
    fill(one)
    base = highlights.baseOf(one.id)
    draft = one.comment
    leave.sync()
  }
  function fill(one: BookHighlight): void {
    popup.comment = one.comment
    popup.highlight = { color: one.color, meaning: one.meaning }
  }
  function closeComment(): void {
    popup.open = false
    popup.annId = ''
    draft = ''
    popup.comment = ''
    leave.sync()
  }
  watch(highlights.list, () => {
    const one = popup.open ? highlights.byId(popup.annId) : null
    if (one && draft.trim() === popup.comment.trim() && one.comment !== popup.comment) {
      // The box shows the text of a new epoch.
      popup.epoch += 1
      start(one)
    } else if (one) fill(one)
    else if (popup.open && !leave.dirty()) closeComment()
  })
  async function change(id: string, make: (stored: BookHighlight['stored']) => BookHighlight['stored'], seen?: typeof base): Promise<boolean> {
    const one = highlights.byId(id)
    if (!one) return false
    try {
      await highlights.write(id, make(one.stored), seen ?? undefined)
      return true
    } catch {
      notKept()
      return false
    }
  }
  async function saveComment(text: string): Promise<void> {
    const { annId, epoch } = popup
    const kept = await change(annId, (stored) => ({ ...stored, contents: text.trim() }), base)
    // What was typed during the save is not saved yet.
    if (kept && popup.epoch === epoch && draft.trim() === text.trim()) closeComment()
  }
  function setMeaning(meaning: NamedMeaning | null): void {
    void change(popup.annId, (stored) => {
      const { prksMeaning: _before, ...custom } = stored.custom ?? {}
      return { ...stored, color: meaning?.color ?? stored.color, custom: { ...custom, ...(meaning ? { prksMeaning: meaning.id } : {}) } }
    }).then((kept) => {
      const one = highlights.byId(popup.annId)
      // A refused change leaves the box of the meaning that the highlight still has.
      if (!kept && one) fill(one)
    })
  }
  async function remove(id: string): Promise<boolean> {
    if (!await window.prksConfirmDeletePdfAnnotation?.() || !isShown()) return false
    try {
      await highlights.write(id, null)
      if (popup.annId === id) closeComment()
      return true
    } catch {
      notKept()
      return false
    }
  }
  async function quote(id: string): Promise<PassageNotice | null> {
    const here = highlightsHere.value.find(({ mark }) => mark.id === id)
    return here ? passages.save(owner, handle, here.start, here.end, isShown, id) : null
  }

  // -- the list of highlights -------------------------------------------------------------------

  const items = computed(() => highlights.list.value.map((one, index): WorkPdfAnnotationDrawerItem => ({
    id: one.id, index, text: one.quote, comment: one.comment, pageLabel: partOf(one), pageIndex: one.section,
    wikiLink: linkTo(one), metadataLabels: [], highlight: { color: one.color, meaning: one.meaning },
  })))
  const linkTo = (one: BookHighlight) => `[[pdf:${one.id}|${excerpt(one.quote, 80).replace(/[[\]|]/g, ' ')}]]`
  const drawer = computed<AnnotationDrawerView>(() => ({
    open: true, epoch: 1, viewerToken: 1, selectedId: popup.annId, published: highlights.known.value, items: items.value, generation, placement: 'pinned',
    status: highlights.known.value ? t('work.annotations.count', { count: items.value.length }) : connected.value ? '' : t('book.highlightsOffline'),
  }))
  async function copyLink(id: string): Promise<boolean> {
    const one = highlights.byId(id)
    if (!one || !window.prksCopyTextToClipboard) return false
    return window.prksCopyTextToClipboard(linkTo(one)).then(() => true, () => false)
  }

  // -- places that PRKS asks for ----------------------------------------------------------------

  const wanted = shallowRef<{ readonly highlight?: string; readonly passage?: string } | null>(null)
  async function showMarked(section: number, mark: MarkedText): Promise<boolean> {
    if (!await reading.jump({ section, at: mark.start })) return false
    const place = reading.section.value && findMarked(reading.section.value, mark)
    if (!place) return false
    reading.view.value?.go(place.start)
    shownWords.value = { section, ...place }
    return true
  }
  watch([wanted, highlights.list, highlights.known, passages.known, passages.marks, reading.section], async () => {
    const { value: want } = wanted
    if (!want || !reading.section.value) return
    const one = want.highlight ? highlights.byId(want.highlight) : null
    const mark = want.passage ? passages.marks.value.find(({ id }) => id === want.passage) : null
    if (!one && !mark) {
      if (want.passage && passages.known.value) {
        wanted.value = null
        void window.prksAlertMessage?.(t('passages.notShown'), t('passages.link.unavailableTitle'))
      }
      return
    }
    wanted.value = null
    await showMarked(one ? one.section : mark!.pageIndex, one ?? mark!)
  })
  const handle: BookHandle = {
    workId, assetId, correction: '',
    document: () => passages.shown.value,
    highlights: () => highlights.list.value.map((one) => ({ id: one.id, displayText: excerpt(one.quote, 80) })),
    showHighlight: (id) => { wanted.value = { highlight: id } },
    showPassage: (id) => { wanted.value = { passage: id } },
  }
  if (!props.further) owner?.setResource?.('book', handle)
  if (owner && !props.further) wanted.value = window.prksTakeBookJump?.(owner, workId) ?? null

  /** A click on a highlight opens its comment. */
  function clicked(x: number, y: number): boolean {
    const hit = highlightsHere.value.filter(({ start, end }) => reading.view.value?.holds(start, end, x, y)).at(-1)
    shownWords.value = null
    if (hit) void openComment(hit.mark.id)
    return !!hit
  }
  async function showHighlight(id: string): Promise<void> {
    const one = highlights.byId(id)
    if (one) await showMarked(one.section, one)
  }
  async function editFromList(id: string): Promise<void> {
    await showHighlight(id)
    await nextTick()
    await openComment(id)
  }
  const popupWords = computed(() => (popup.open ? highlightsHere.value.find(({ mark }) => mark.id === popup.annId) ?? null : null))

  onBeforeUnmount(() => {
    selected.value = null
    document.removeEventListener('selectionchange', readSelection)
    document.removeEventListener('pointerdown', onDown, true)
    document.removeEventListener('pointerup', onUp, true)
    document.removeEventListener('pointercancel', onUp, true)
    highlights.stop()
    passages.stop()
    if (owner && !owner.destroyed && owner.getResource?.('book') === handle) owner.setResource?.('book', null)
  })

  return {
    editable, readOnly, selected, notice, busy, highlight, savePassage, toProject, follow, copyWords, dropSelection,
    popup, popupWords, onDraft, openComment, closeComment, saveComment, setMeaning, remove, quote,
    drawer, copyLink, showHighlight, editFromList, clicked, wanted,
  }
}
