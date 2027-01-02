<script setup lang="ts">
import { useResizeObserver } from '@vueuse/core'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { isAbortError, PrksApiError } from '../../api/http'
import { arrangePages, atLibrary, keepPage, PagesChanged, pictureCopyUrl, pictureSize, readPages, smallPictureUrl, type LibraryHit, type PageTurn, type AnsweredPage, type PicturePage, type PictureRegion, type PictureTour, type ShownPicture } from '../../api/pictures'
import { coverChanged } from '../../components/work-card'
import { managedPdfChanged } from '../work/managed-pdf-changed'
import { processingErrorMessage } from '../../api/processing-items'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { useConnected } from '../../components/use-connected'
import { newDomId } from '../../components/dom-id'
import { formatters, t, type LiveText } from '../../i18n'
import { readOnly } from '../library-role/role'
import { sayPlaceGone, shownPages, type PagePlace, type TourPlace } from '../places/open'
import type { SourcePlace } from '../places/place'
import { addPages, importSent, PAGES_MAX, PagesNotRead, PagesUnsure, pictureRefused, picturesOf } from './add'
import ComparePictures from './ComparePictures.vue'
import { pickComparison, type ComparedFile } from './compare-with'
import LibraryLine from './LibraryLine.vue'
import LibrarySearch from './LibrarySearch.vue'
import { useMarking } from './marking'
import { mapPlacesChanged, mapsOfSame } from './map-places'
import { moved, putPages, refreshOpenPages, type WorkPictures } from './pages'
import PageRegions from './PageRegions.vue'
import PageStrip from './PageStrip.vue'
import PageTours from './PageTours.vue'
import PageTranscription from './PageTranscription.vue'
import { nextIn, parts, pinAt, pinsOf } from './pins'
import { boxAround, regionAt, viewBox, type Box, type Matrix, type Point, type RegionShape } from './region-shape'
import RegionLayer from './RegionLayer.vue'
import { useRegions } from './regions'
import TourCard from './TourCard.vue'
import { useTours, type TourView } from './tours'
import { MOST_ZOOM, pictureView, type PictureView } from './viewer'

const props = defineProps<{
  workId: string
  title: string
  pictures: WorkPictures
  /** The page of a followed link. */
  place?: SourcePlace | null
  /** What the search found in the transcriptions: the first page that holds it opens. */
  found?: readonly string[] | null
}>()

const { pages, from } = props.pictures
const pane = ref<HTMLElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const keysId = newDomId()
const hintId = newDomId()
const shapeId = newDomId()
const connected = useConnected()

const current = ref(pages[firstPage() - 1]!.asset_id)
/** A page that somebody deleted gives way to the one that stands in its place. */
let stood = firstPage() - 1
const at = computed(() => Math.max(0, pages.findIndex((page) => page.asset_id === current.value)))
const page = computed(() => pages[at.value]!)
const rows = computed(() => pages.map((one) => ({ id: one.asset_id, name: one.name, src: smallPictureUrl(one) })))
watch(() => pages.map((one) => one.asset_id), (ids) => {
  if (!ids.includes(current.value)) current.value = ids[Math.min(stood, ids.length - 1)]!
  stood = at.value
})

function remembers(): boolean {
  return window.prksGetPdfRememberLastPageEnabled?.() !== false
}

/** The page of a link, from 1: that of its region, else the one with the number. 0 when the file does not have it. */
function pageOf({ page: number, region }: PagePlace, of: readonly PicturePage[] = pages): number {
  const marked = region ? of.findIndex((one) => one.regions.some(({ id }) => id === region)) + 1 : 0
  return marked || (number <= of.length ? number : 0)
}
function firstPage(): number {
  if (props.place?.kind === 'page') return pageOf(props.place) || 1
  if (!remembers()) return 1
  const left = window.prksReadingPlaces?.open(pages[0]!.asset_id, props.pictures.left)
  const there = left?.picture ? pages.findIndex((one) => one.asset_id === left.picture) + 1 : 0
  return there || (left && left.page <= pages.length ? left.page : 1)
}

/** Pages that are still on their way arrive after the pane closed. Nobody looks at them then. */
let closed = false

function open(id: string): void {
  // The card of a running tour never stands under another page.
  if (!closed && id !== current.value) endTour()
  turnTo(id)
}
function turnTo(id: string): void {
  if (closed || id === current.value) return
  dropView()
  current.value = id
  matrix.value = null
  stood = at.value
  if (remembers()) window.prksReadingPlaces?.save(pages[0]!.asset_id, { page: at.value + 1, picture: id }, Date.now())
}
function step(by: number): void {
  const next = pages[at.value + by]
  if (next) open(next.asset_id)
}
function showPlace(place: PagePlace | TourPlace): void {
  stopComparing()
  if (place.kind === 'tour') {
    const tour = tours.find(place.tour)
    if (tour) return startTour(tour)
    endTour()
    open(pages[0]!.asset_id)
    return sayPlaceGone(place, t('pictures.tour.goneFromFile'))
  }
  endTour()
  open(pages[(pageOf(place) || 1) - 1]!.asset_id)
  const region = page.value.regions.find(({ id }) => id === place.region)
  if (region) showRegion(region)
  else sayGone(place)
}
/** Tells what of a link the file does not have. */
function sayGone(place: PagePlace, of: readonly PicturePage[] = pages): void {
  if (!pageOf(place, of)) sayPlaceGone(place, t('pictures.short', { count: of.length }))
  else if (place.region) sayPlaceGone(place, t('pictures.region.goneFromFile'))
}

// The picture

/** Where the picture stands in the pane. Null until it does. */
const matrix = shallowRef<Matrix | null>(null)
const view = shallowRef<PictureView | null>(null)
const zoom = ref(0)
const opening = ref(true)
const problem = shallowRef<LiveText | null>(null)
const size = shallowRef<ShownPicture | null>(null)
/** By page and source: a page that somebody saves in PRKS has other tiles from then on. */
const sizes = new Map<string, ShownPicture>()
let asked = new AbortController()

/** Why the picture did not come: the library and PRKS can each be out of reach. */
const noPicture = (): LiveText => (atLibrary(page.value) && connected.value ? () => t('pictures.library.noPicture') : () => t('pictures.offline'))

/** `again`: the same page opens once more, so a running tour keeps its part of it. */
async function showPicture(again = false): Promise<void> {
  asked.abort()
  asked = new AbortController()
  const { signal } = asked
  const id = current.value
  const source = `${id} ${page.value.url}`
  opening.value = true
  matrix.value = null
  problem.value = null
  try {
    size.value = sizes.get(source) ?? null
    if (!size.value) view.value?.clear()
    const found = size.value ?? await pictureSize(id, signal, atLibrary(page.value))
    if (signal.aborted) return
    sizes.set(source, found)
    size.value = found
    const held = view.value ?? await pictureView(stage.value!, {
      zoomed: (ratio) => { zoom.value = ratio },
      // While a picture opens, the viewer still has the one before.
      failed: () => { if (!opening.value) problem.value = noPicture() },
      placed,
      draws: () => marking.on.value,
      pressed: marking.pressed, dragged: marking.dragged, released: marking.released, pinched: marking.pinched,
      clicked,
    })
    if (signal.aborted) {
      if (held !== view.value) held.destroy()
      return
    }
    view.value = held
    if (again) wanted ??= partOfStep()
    held.open(id, found, page.value.turn)
    opening.value = false
  } catch (error) {
    if (signal.aborted) return
    opening.value = false
    problem.value = error instanceof PrksApiError && error.code === 'IIIF_UNAVAILABLE' ? noPicture()
      : error instanceof PrksApiError && error.status === 503 ? () => t('pictures.cannotShow') : requestFailureText(error, () => t('pictures.offline'))
  }
}
watch(() => [current.value, page.value.url] as const, ([id, url], [before, was]) => {
  if (id === before && url !== was) void showPicture(true)
})
watch(current, () => {
  marking.cancel()
  matrix.value = null
  void showPicture()
})
watch(() => page.value.turn, (turn, before) => {
  if (turn === before) return
  if (matrix.value) wanted ??= partOfStep()
  view.value?.turn(turn)
})
watch(connected, (now) => { if (now && problem.value) void showPicture(true) })

const percent = computed(() => zoom.value ? formatters().number(zoom.value, { style: 'percent', maximumFractionDigits: 0 }) : '')

function onKeydown(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (marking.key(event) || tourKey(event)) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  // A click puts the focus on an element that the viewer made in the stage.
  if (!stage.value?.contains(event.target as Node)) return
  const run = {
    ArrowLeft: () => view.value?.move(-0.2, 0), ArrowRight: () => view.value?.move(0.2, 0),
    ArrowUp: () => view.value?.move(0, -0.2), ArrowDown: () => view.value?.move(0, 0.2),
    '+': () => view.value?.zoomBy(1.4), '=': () => view.value?.zoomBy(1.4), '-': () => view.value?.zoomBy(1 / 1.4),
    '0': () => view.value?.fit(), '1': () => view.value?.fullSize(),
    PageDown: () => step(1), PageUp: () => step(-1),
  }[event.key]
  if (!run) return
  event.preventDefault()
  run()
}

// Regions and transcription

const regions = useRegions(props.workId, pages, page)
const tours = useTours(props.workId, props.pictures.tours)
const regionList = ref<InstanceType<typeof PageRegions> | null>(null)
const transcription = ref<InstanceType<typeof PageTranscription> | null>(null)
const written = computed(() => tours.tours.tours.length > 0 || pages.some((one) => one.regions.length > 0 || one.transcription_revision > 0))
const panel = ref(written.value)
const panelId = newDomId()
/** The part that a picture shows as soon as it stands in the pane. */
let wanted: { readonly on: string; readonly box: Box; readonly fills: boolean } | null = null
/** Counts the parts of a page that were asked for, so that an older one never comes after a newer one. */
let viewsAsked = 0
function dropView(): void {
  wanted = null
  viewsAsked += 1
}
/** Where the library found the words. */
const foundBox = shallowRef<{ id: string; shape: RegionShape } | null>(null)

const marking = useMarking({
  matrix,
  view: () => ({ width: stage.value?.clientWidth ?? 0, height: stage.value?.clientHeight ?? 0 }),
  done: (shape, region, place) => {
    panel.value = true
    if (region) void regions.reshape(region, shape)
    else void regions.add(shape, place).then((kept) => { if (kept) void regionList.value?.focusForm() })
  },
})
const { on: markingOn, shape: markShape, place: markPlace, draft: markDraft, again: markAgain, said: markSaid } = marking
const waiting = computed(() => (regions.unsaved.value?.assetId === current.value ? regions.unsaved.value : null))
const drawn = computed(() => page.value.regions.filter(({ id }) => id !== markAgain.value?.id && id !== waiting.value?.id))
/** What the user draws, or drew and the server does not have yet. */
const draft = computed(() => markDraft.value ?? waiting.value ?? (foundBox.value?.id === current.value ? foundBox.value.shape : null))
const pins = computed(() => (matrix.value ? pinsOf(matrix.value, drawn.value, regions.selected.value) : []))
const shapes = computed<RegionShape['shape'][]>(() => (markPlace.value ? ['point', 'rect', 'free'] : ['rect', 'free']))
const SHAPES = {
  point: { name: 'pictures.place.point', hint: 'pictures.place.hintPoint' },
  rect: { name: 'pictures.region.rect', hint: 'pictures.region.hintRect' },
  free: { name: 'pictures.region.free', hint: 'pictures.region.hintFree' },
} as const
const draftColor = computed(() => (markDraft.value ? markAgain.value : waiting.value)?.color ?? regions.color.value)

watch(() => regions.orphans.value.length, (now, before) => { if (now > before) panel.value = true })
function mark(region: PictureRegion | null = null, place?: boolean): void {
  const { assetId } = regions.unsaved.value ?? {}
  if (assetId && pages.some((one) => one.asset_id === assetId)) {
    open(assetId)
    panel.value = true
    regions.remind()
    void regionList.value?.focusRetry()
    return
  }
  regions.forget()
  marking.start(region, place)
  stage.value?.focus()
}
function placed(next: Matrix): void {
  // The viewer still has the picture of the page before.
  if (opening.value) return
  matrix.value = next
  if (!wanted) return
  const { on, box, fills } = wanted
  wanted = null
  const mine = viewsAsked
  // The viewer is still at work on the picture that it opened.
  requestAnimationFrame(() => {
    if (current.value !== on || mine !== viewsAsked) return
    if (fills) view.value?.fill(box, true)
    else view.value?.show(box)
  })
}
function showBox(box: Box): void {
  dropView()
  if (matrix.value) view.value?.show(box)
  else wanted = { on: current.value, box, fills: false }
}
function forgetHit(): void {
  if (!foundBox.value) return
  dropView()
  foundBox.value = null
}
function showHit({ asset_id: id, box }: LibraryHit): void {
  // The card of a tour never stands beside another part of its page.
  endTour()
  open(id)
  dropView()
  regions.selected.value = ''
  foundBox.value = box ? { id, shape: { shape: 'rect', points: box } } : null
  if (!box) return view.value?.fit()
  const [left, top, right, bottom] = box as [number, number, number, number]
  showBox({ left, top, right, bottom })
}
function showRegion(region: PictureRegion): void {
  endTour()
  panel.value = true
  regions.selected.value = region.id
  foundBox.value = null
  showBox(boxAround([region]))
}
function clicked(point: Point): void {
  if (!matrix.value) return
  foundBox.value = null
  const pin = pinAt(pins.value, regions.selected.value, point)
  if (pin && pin.regions.length > 1 && parts(matrix.value, pin, MOST_ZOOM / zoom.value)) {
    view.value?.show(boxAround(pin.regions))
    return
  }
  const region = pin ? nextIn(pin, page.value.regions, regions.selected.value) : regionAt(matrix.value, page.value.regions, point)
  regions.selected.value = region?.id ?? ''
  if (region) panel.value = true
}
const overRegion = ref(false)
function onPointerMove(event: PointerEvent): void {
  const box = stage.value!.getBoundingClientRect()
  const point = { x: event.clientX - box.left, y: event.clientY - box.top }
  overRegion.value = !markingOn.value && !!matrix.value
    && !!(pinAt(pins.value, regions.selected.value, point) ?? regionAt(matrix.value, page.value.regions, point))
}
function insert(region: PictureRegion): void {
  regions.selected.value = region.id
  insertPlace('region')
}
function transcribe(): void {
  panel.value = true
  void transcription.value?.write()
}

// Tours

const list = ref<InstanceType<typeof PageTours> | null>(null)
const body = ref<HTMLElement | null>(null)
/** A running tour took the place of the open panel in a narrow pane. */
let hidPanel = false
const narrow = ref(false)
const isNarrow = (): boolean => !!body.value && getComputedStyle(body.value).flexDirection === 'column'
useResizeObserver(body, () => { narrow.value = isNarrow() })
function hidePanel(): void {
  if (!panel.value) return
  panel.value = false
  hidPanel = true
}
function bringPanelBack(): void {
  if (hidPanel) panel.value = true
  hidPanel = false
}
watch(narrow, (now) => {
  if (!tours.running.value) return
  if (now) hidePanel()
  else bringPanelBack()
})
let drawnRun: typeof tours.running.value = null
const viewNow = (): TourView | null => (matrix.value && stage.value
  ? { asset_id: current.value, box: viewBox(matrix.value, { width: stage.value.clientWidth, height: stage.value.clientHeight }) } : null)
function showStep({ steps }: PictureTour, at: number): void {
  const { asset_id: id, box } = steps[at]!
  if (!pages.some((one) => one.asset_id === id)) return
  turnTo(id)
  regions.selected.value = ''
  foundBox.value = null
  const [left, top, right, bottom] = box as [number, number, number, number]
  const part = { left, top, right, bottom }
  dropView()
  if (matrix.value) view.value?.fill(part)
  else wanted = { on: current.value, box: part, fills: true }
}
function partOfStep(): typeof wanted {
  const step = tours.now.value?.step
  if (step?.asset_id !== current.value) return null
  const [left, top, right, bottom] = step.box as [number, number, number, number]
  return { on: step.asset_id, box: { left, top, right, bottom }, fills: true }
}
/** Each start gives a new card, which takes the focus. */
const run = ref(0)
function startTour(tour: PictureTour): void {
  stopComparing()
  if (!tour.steps.length) {
    endTour()
    dropView()
    tours.opened.value = tour.id
    panel.value = true
    return
  }
  marking.cancel()
  if (isNarrow()) hidePanel()
  run.value += 1
  tours.running.value = { tour: tour.id, at: 0 }
  // The picture has its new size then.
  void nextTick(() => showStep(tour, 0))
}
function goToStep(tour: PictureTour, at: number): void {
  tours.running.value = { tour: tour.id, at }
  showStep(tour, at)
}
function stepTour(by: number): void {
  const now = tours.now.value
  if (now?.tour.steps[now.at + by]) goToStep(now.tour, now.at + by)
}
/** The card and the picture never show different steps. */
function chooseStep(tour: PictureTour, at: number): void {
  if (tours.now.value) goToStep(tour, at)
  else showStep(tour, at)
}
function endTour(): void {
  const now = tours.running.value
  if (!now) return
  tours.running.value = null
  dropView()
  bringPanelBack()
}
function endHere(): void {
  const id = tours.now.value?.tour.id
  endTour()
  if (id && panel.value) void list.value?.focusStart(id)
  else stage.value?.focus()
}
watch(tours.now, (now, before) => {
  if (!now) return endTour()
  // Another pane or member changed what the card describes.
  const moves = before?.tour.id !== now.tour.id || drawnRun !== tours.running.value
  drawnRun = tours.running.value
  if (!moves && (before!.step.asset_id !== now.step.asset_id || before!.step.box.join() !== now.step.box.join())) showStep(now.tour, now.at)
})
function tourKey({ key }: KeyboardEvent): boolean {
  if (!tours.now.value) return false
  if (key === 'Escape') endHere()
  else if (key === 'ArrowRight' || key === 'ArrowLeft') stepTour(key === 'ArrowRight' ? 1 : -1)
  else return false
  return true
}
/** What the user chose to put into the notes. Without a choice it is the running tour, then the open page. */
let linked: PictureTour | 'region' | null = null
function insertPlace(what: PictureTour | 'region'): void {
  linked = what
  if (pane.value) window.prksInsertPlaceInNotes?.(pane.value, props.workId)
  linked = null
}

// Changes of the pages

const busy = ref(false)
const failure = shallowRef<LiveText | null>(null)
/** Pages were added, and the list does not show them yet. */
const unread = ref(false)
/** Pictures that are pages by now, or not: nothing else changes until the server tells. */
const unsure = shallowRef<PagesUnsure['sent'] | null>(null)
const working = shallowRef<LiveText | null>(null)
/** For a screen reader: what was done without another sign near the button. */
const said = shallowRef<LiveText | null>(null)
const canEdit = computed(() => !readOnly.value)
const paused = computed(() => busy.value || !connected.value)
const locked = computed(() => paused.value || !!unsure.value)

async function change(run: () => Promise<AnsweredPage[]>, explain: (error: unknown) => LiveText): Promise<boolean> {
  if (paused.value) return false
  busy.value = true
  failure.value = null
  unread.value = false
  unsure.value = null
  // The other maps name the pages of the places that they share with these.
  const shared = mapsOfSame(pages.flatMap(({ regions: own }) => own))
  const others = shared instanceof Promise ? await shared : shared
  others.delete(props.workId)
  try {
    putPages(props.workId, await run())
    managedPdfChanged(props.workId)
    coverChanged(props.workId)
    return true
  } catch (error) {
    if (error instanceof PagesChanged) {
      if (error.now.length) putPages(props.workId, error.now)
      failure.value = () => t('pictures.changed')
    } else if (error instanceof PagesNotRead) {
      managedPdfChanged(props.workId)
      unread.value = true
      failure.value = () => t('pictures.notRead')
    } else if (error instanceof PagesUnsure) {
      unsure.value = error.sent
      failure.value = () => t('pictures.unsure')
    } else failure.value = explain(error)
    return false
  } finally {
    // Without an answer the change can be kept too.
    mapPlacesChanged()
    others.forEach(refreshOpenPages)
    busy.value = false
    working.value = null
  }
}

const arrange = async (next: PicturePage[], base = [...pages]) => !locked.value && change(() => arrangePages(props.workId, base, next), (error) => requestFailureText(error, () => t('pictures.notSaved')))

function turn(by: 90 | 270): void {
  const id = current.value
  void arrange(pages.map((one) => (one.asset_id === id ? { ...one, turn: (one.turn + by) % 360 as PageTurn } : one)))
}
function move(from: number, to: number): void {
  if (to >= 0 && to < pages.length) void arrange(moved(pages, from, to))
}
async function remove(nth: number): Promise<void> {
  const { asset_id: id, name } = pages[nth]!
  const shown = [...pages]
  const confirmed = await window.prksConfirmDestructive?.({
    title: t('pictures.deleteTitle', { page: nth + 1 }), message: t('pictures.deleteMessage', { name }), confirmLabel: t('pictures.deletePage'),
  })
  if (confirmed) await arrange(shown.filter((one) => one.asset_id !== id), shown)
}

/** A page whose saving got no answer, and nothing told yet whether PRKS has it. */
let unanswered: { id: string; error: unknown } | null = null

/** The pages when PRKS has the page after all: a lost answer looks like a refusal, and so does the second request. */
async function pagesIfKept(id: string, error: unknown): Promise<PicturePage[]> {
  unanswered = { id, error }
  const now = await readPages(props.workId).catch(() => { throw error })
  unanswered = null
  if (now.some((one) => one.asset_id === id && !atLibrary(one))) return now
  throw error
}
async function keep(id = current.value, run = () => keepPage(id)): Promise<void> {
  const noPageThere = (error: unknown) => error instanceof PrksApiError && error.code === 'IIIF_UNAVAILABLE'
  working.value = () => t('pictures.library.keeping')
  if (await change(
    () => run().catch((error: unknown) => { if (noPageThere(error)) throw error; return pagesIfKept(id, error) }),
    (error) => noPageThere(error) ? () => t('pictures.library.noPicture') : requestFailureText(error, () => t('pictures.notSaved')),
  )) said.value = () => t('pictures.library.kept')
}

async function readAgain(): Promise<void> {
  const last = pages.length
  if (!(await change(() => readPages(props.workId).catch(() => { throw new PagesNotRead() }), () => () => t('pictures.notRead')))) return
  if (pages[last]) open(pages[last].asset_id)
}
async function askAgain(): Promise<void> {
  const sent = unsure.value
  if (!sent) return readAgain()
  const last = pages.length
  if (await change(() => importSent(props.workId, sent), notAdded()) && pages[last]) open(pages[last].asset_id)
}
watch(connected, (now) => {
  if (!now) return
  if (unread.value || unsure.value) void askAgain()
  else if (unanswered) {
    const { id, error } = unanswered
    void keep(id, () => Promise.reject(error))
  }
})

const notAdded = (name?: () => string | undefined) => (error: unknown): LiveText => {
  const reason = isAbortError(error) ? t('pictures.notAdded') : processingErrorMessage(error, t('pictures.notAdded'))
  const wrong = pictureRefused(error) ? name?.() : null
  return () => wrong ? t('pictures.refused', { name: wrong, reason }) : reason
}

async function add(files: readonly File[]): Promise<void> {
  if (locked.value) return
  const { pictures, others } = await picturesOf(files)
  if (others.length) {
    failure.value = () => t('pictures.notPictures', { count: others.length, name: others[0]!.name })
    return
  }
  const last = pages.length
  if (last + pictures.length > PAGES_MAX) {
    failure.value = () => t('pictures.tooMany', { count: PAGES_MAX })
    return
  }
  let sending = 0
  if (await change(() => addPages(props.workId, pictures, (number) => {
    sending = number
    working.value = () => t('pictures.sending', { number, count: pictures.length })
  }), notAdded(() => pictures[sending - 1]?.name)) && pages[last]) open(pages[last].asset_id)
}

const dropping = ref(false)
function takesDrop(event: DragEvent): boolean {
  return canEdit.value && !locked.value && !comparing.value && !!event.dataTransfer?.types.includes('Files')
}
function onDragOver(event: DragEvent): void {
  if (!takesDrop(event)) return
  event.preventDefault()
  dropping.value = true
}
function onDrop(event: DragEvent): void {
  dropping.value = false
  if (!takesDrop(event)) return
  event.preventDefault()
  void add([...event.dataTransfer!.files])
}

// Another picture beside this one

const comparing = shallowRef<readonly [ComparedFile, ComparedFile] | null>(null)
/** The number of the page on each side of the comparison. */
const compared = shallowRef<readonly [number, number]>([1, 1])
/** Counts the choices. An answer for an older one opens nothing. */
let choice = 0
function stopComparing(): void {
  choice += 1
  comparing.value = null
}
async function compare(): Promise<void> {
  const mine = ++choice
  const superseded = () => closed || mine !== choice
  const own = () => ({ workId: props.workId, title: props.title, pages, page: current.value })
  const other = await pickComparison(props.workId, own, superseded)
  if (superseded() || !other) return
  endTour()
  marking.cancel()
  comparing.value = [own(), other]
}
const comparison = ref<InstanceType<typeof ComparePictures> | null>(null)
function showBeside({ pages: of }: ComparedFile, place: PagePlace): void {
  const number = pageOf(place, of) || 1
  const region = of[number - 1]!.regions.find(({ id }) => id === place.region)
  comparison.value?.showInSecond(number, region ? boxAround([region]) : null)
  if (!region) sayGone(place, of)
}
function endComparing(): void {
  stopComparing()
  void nextTick(() => menuButton.value?.$el.focus())
}

// The page menu

type Action = 'compare' | 'keep' | 'earlier' | 'later' | 'copy' | 'download' | 'delete'
const menuButton = ref<{ $el: HTMLElement } | null>(null)
const menuOpen = ref(false)
/** With the page that the menu was open for: another pane can delete it before the menu has closed. */
let chosen: { readonly action: Action; readonly page: PicturePage } | null = null
/** Whether the original holds the place where it was taken. A download waits until this is known, or known to stay open. */
const holds = computed(() => size.value?.place ?? (opening.value ? 'checking' : 'unknown'))
const several = computed(() => (size.value?.frames ?? 1) > 1)
const placeNote = computed(() => {
  if (holds.value === 'none' || atLibrary(page.value)) return ''
  if (holds.value === 'checking') return t('pictures.placeChecking')
  const said = holds.value === 'unknown' ? t('pictures.placeUnknown') : several.value ? t('pictures.placeHeldInFile') : t('pictures.placeHeld')
  return size.value && !size.value.has_copy ? `${said} ${t('pictures.placeNoCopy')}` : said
})
const waits = (id: Action) => (id === 'download' ? holds.value === 'checking' : id !== 'compare' && id !== 'copy' && locked.value)
const entries = computed(() => [
  { id: 'compare', icon: 'columns-2', label: t('pictures.compare.with') },
  ...(canEdit.value && page.value.may_keep ? [{ id: 'keep', icon: 'download', label: t('pictures.library.keep') }] : []),
  ...(canEdit.value && at.value > 0 ? [{ id: 'earlier', icon: 'arrow-left', label: t('pictures.earlier') }] : []),
  ...(canEdit.value && at.value < pages.length - 1 ? [{ id: 'later', icon: 'arrow-right', label: t('pictures.later') }] : []),
  ...(size.value?.has_copy ? [{ id: 'copy', icon: 'map-pin-off', label: several.value ? t('pictures.downloadFirst') : t('pictures.downloadCopy') }] : []),
  ...(atLibrary(page.value) ? [] : [{ id: 'download', icon: 'download', label: t('pictures.download') }]),
  ...(canEdit.value && pages.length > 1 ? [{ id: 'delete', icon: 'trash', label: t('pictures.deletePage') }] : []),
] as { id: Action; icon: string; label: string }[])

function runChosen(event: Event): void {
  event.preventDefault()
  menuButton.value?.$el.focus()
  if (!chosen) return
  const { action, page: { asset_id: id, url, name } } = chosen
  chosen = null
  if (action === 'copy') return download(pictureCopyUrl(id), name.replace(/(\.[^.]*)?$/, '.jpg'))
  if (action === 'download') return url ? download(url, name) : undefined
  const from = pages.findIndex((one) => one.asset_id === id)
  if (from < 0) return
  if (action === 'compare') void compare()
  else if (action === 'keep') void keep(id)
  else if (action === 'earlier') move(from, from - 1)
  else if (action === 'later') move(from, from + 1)
  else void remove(from)
}
function download(href: string, name: string): void {
  const link = document.createElement('a')
  link.href = href
  link.download = name
  link.click()
}

onMounted(() => {
  shownPages(pane.value!, {
    place: () => {
      if (comparing.value) return { place: { kind: 'page', page: compared.value[0] }, region: 0 }
      const tour = linked ?? tours.now.value?.tour
      if (tour && tour !== 'region') return { place: { kind: 'tour', tour: tour.id }, region: tour.title }
      const region = regions.chosen.value
      return { place: { kind: 'page', page: at.value + 1, ...(region ? { region: region.id } : {}) }, region: region?.name || (region?.number ?? 0) }
    },
    beside: () => {
      const other = comparing.value?.[1]
      return other ? { workId: other.workId, title: other.title, place: { kind: 'page', page: compared.value[1] }, show: (place) => { showBeside(other, place) } } : null
    },
    show: showPlace,
  })
  if (props.place?.kind === 'page' || props.place?.kind === 'tour') showPlace(props.place)
  if (props.found) panel.value = true
  void showPicture()
})
onBeforeUnmount(() => {
  closed = true
  asked.abort()
  view.value?.destroy()
})
</script>

<template>
  <div
    ref="pane" class="work-pdf-pane work-pictures" :class="{ 'work-pictures--over': dropping }"
    @dragover="onDragOver" @dragleave="dropping = false" @drop="onDrop"
  >
    <ComparePictures v-if="comparing" :key="`${comparing[1].workId} ${comparing[1].page}`" ref="comparison" :first="comparing[0]" :second="comparing[1]" @pages="compared = $event" @close="endComparing" />
    <div class="work-pictures__all" :inert="!!comparing">
    <div class="work-pictures__bar" role="toolbar" :aria-label="t('pictures.toolbar')">
      <span class="work-pictures__group">
        <PrksIconButton :label="t('pictures.zoomOut')" :title="t('pictures.zoomOut')" class="work-pictures__zoom-step" data-zoom-out @click="view?.zoomBy(1 / 1.4)"><PrksIcon name="minus" size="nav" /></PrksIconButton>
        <button type="button" class="prks-btn prks-btn--ghost prks-btn--sm work-pictures__zoom" data-zoom :aria-label="t('pictures.fullSize', { zoom: percent })" :title="t('pictures.fullSizeTitle')" @click="view?.fullSize()">{{ percent }}</button>
        <PrksIconButton :label="t('pictures.zoomIn')" :title="t('pictures.zoomIn')" class="work-pictures__zoom-step" data-zoom-in @click="view?.zoomBy(1.4)"><PrksIcon name="plus" size="nav" /></PrksIconButton>
        <PrksIconButton :label="t('pictures.fit')" :title="t('pictures.fit')" data-fit @click="view?.fit()"><PrksIcon name="maximize" size="nav" /></PrksIconButton>
      </span>
      <span v-if="canEdit" class="work-pictures__group" data-prks-edit>
        <PrksIconButton :label="t('pictures.turnLeft')" :title="t('pictures.turnLeft')" :disabled="locked" data-turn-left @click="turn(270)"><PrksIcon name="rotate-ccw" size="nav" /></PrksIconButton>
        <PrksIconButton :label="t('pictures.turnRight')" :title="t('pictures.turnRight')" :disabled="locked" data-turn-right @click="turn(90)"><PrksIcon name="rotate-cw" size="nav" /></PrksIconButton>
      </span>
      <span v-if="canEdit" class="work-pictures__group" data-prks-edit>
        <PrksButton size="sm" icon="map-pin" data-add-place :title="t('pictures.place.add')" :variant="markingOn && markPlace ? 'primary' : 'secondary'" :aria-pressed="markingOn && markPlace" :disabled="locked || regions.busy.value || !matrix" @click="markingOn && markPlace ? marking.cancel() : mark(null, true)"><span class="work-pictures__word">{{ t('pictures.place.add') }}</span></PrksButton>
        <PrksButton size="sm" icon="square-dashed" data-mark :title="t('pictures.mark')" :variant="markingOn && !markPlace ? 'primary' : 'secondary'" :aria-pressed="markingOn && !markPlace" :disabled="locked || regions.busy.value || !matrix" @click="markingOn && !markPlace ? marking.cancel() : mark(null, false)"><span class="work-pictures__word">{{ t('pictures.mark') }}</span></PrksButton>
        <PrksButton size="sm" icon="type" data-write :title="t('pictures.transcribe')" @click="transcribe"><span class="work-pictures__word">{{ t('pictures.transcribe') }}</span></PrksButton>
      </span>
      <span class="work-pictures__group work-pictures__where">
        <PrksIconButton :label="t('pictures.previous')" :title="t('pictures.previous')" :disabled="at === 0" @click="step(-1)"><PrksIcon name="chevron-left" size="nav" /></PrksIconButton>
        <span role="status" data-page-now>{{ t('pictures.pageOf', { page: at + 1, count: pages.length }) }}<template v-if="from">{{ ' · ' + page.name }}</template></span>
        <PrksIconButton :label="t('pictures.next')" :title="t('pictures.next')" :disabled="at === pages.length - 1" @click="step(1)"><PrksIcon name="chevron-right" size="nav" /></PrksIconButton>
        <PrksIconButton v-if="canEdit || written || from?.may_search" :label="t('pictures.panel')" :title="t('pictures.panel')" :aria-expanded="panel" :aria-controls="panelId" data-panel @click="panel = !panel"><PrksIcon name="panel-right" size="nav" /></PrksIconButton>
        <DropdownMenuRoot v-model:open="menuOpen" :modal="false">
          <DropdownMenuTrigger as-child>
            <PrksIconButton ref="menuButton" :label="t('pictures.menu')" :title="t('pictures.menu')" data-page-menu><PrksIcon name="ellipsis" size="nav" /></PrksIconButton>
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent class="prks-workspace-menu" side="bottom" align="end" :collision-padding="8" loop @close-auto-focus="runChosen">
              <DropdownMenuLabel v-if="placeNote" class="work-pictures__place" data-place>{{ placeNote }}</DropdownMenuLabel>
              <DropdownMenuItem
                v-for="entry in entries" :key="entry.id" as="button" type="button" class="prks-workspace-menu__item"
                :disabled="waits(entry.id)" :data-page-action="entry.id" @select="chosen = { action: entry.id, page }"
              >
                <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon :name="entry.icon" size="sm" extra-class="prks-workspace-menu__icon-svg" /></span>
                <span class="prks-workspace-menu__label">{{ entry.label }}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenuRoot>
      </span>
    </div>
    <p v-if="failure" class="work-pictures__note work-pictures__note--failed" role="alert">
      {{ failure() }}
      <PrksButton v-if="unread || unsure" size="sm" @click="askAgain">{{ t('common.action.retry') }}</PrksButton>
    </p>
    <p v-else-if="working" class="work-pictures__note" role="status">{{ working() }}</p>
    <LibraryLine v-if="from" class="work-pictures__note" :from="from" :pages="pages" />
    <p v-if="size && size.frames > 1" class="work-pictures__note" data-frames>{{ t('pictures.frames', { count: size.frames }) }}</p>
    <div v-if="markingOn" class="work-pictures__marking" data-marking>
      <PrksChoiceGroup :id="shapeId" v-model="markShape" :label="t('pictures.region.shape')" :choices="shapes" :label-for="(one) => t(SHAPES[one].name)" :disabled="false" />
      <p class="work-pictures__hint" :id="hintId">{{ t(SHAPES[markShape].hint) }} {{ t(markShape === 'point' ? 'pictures.place.hintKeys' : 'pictures.region.hintKeys') }}</p>
      <PrksButton size="sm" variant="ghost" @click="marking.cancel()">{{ t('common.action.cancel') }}</PrksButton>
    </div>
    <p class="prks-sr-only" role="status">{{ markSaid || said?.() }}</p>
    <div ref="body" class="work-pictures__body" :class="{ 'work-pictures__body--panel': panel, 'work-pictures__body--marking': markingOn }">
      <div class="work-pictures__column" @keydown="onKeydown">
      <div class="work-pictures__stage">
        <div
          ref="stage" class="work-pictures__view" :class="{ 'work-pictures__view--marking': markingOn, 'work-pictures__view--region': overRegion }" tabindex="0" role="group" data-picture-view
          :aria-label="t('pictures.pageNamed', { page: at + 1, name: page.name })" :aria-describedby="markingOn ? hintId : keysId" :aria-busy="opening ? 'true' : undefined"
          @pointermove="onPointerMove"
        ></div>
        <RegionLayer v-if="matrix && !opening && !problem" :regions="drawn" :pins="pins" :matrix="matrix" :selected="regions.selected.value" :draft="draft" :draft-color="draftColor" :marking="markingOn" />
        <p :id="keysId" class="prks-sr-only">{{ t('pictures.keys') }}</p>
        <div v-if="problem" class="work-pictures__problem" role="alert">
          <p>{{ problem() }}</p>
          <PrksButton size="sm" @click="showPicture(true)">{{ t('common.action.retry') }}</PrksButton>
        </div>
      </div>
      <TourCard v-if="tours.now.value" :key="run" :tour="tours.now.value.tour" :at="tours.now.value.at" :gone="!pages.some((one) => one.asset_id === tours.now.value!.step.asset_id)" @step="stepTour" @end="endHere" />
      </div>
      <div v-show="panel" :id="panelId" class="work-pictures__panel" role="region" :aria-label="t('pictures.panel')" data-picture-panel>
        <LibrarySearch v-if="from?.may_search" :work-id="workId" :pages="pages" @show="showHit" @forget="forgetHit" />
        <PageRegions ref="regionList" :work-id="workId" :page="page" :regions="regions" :editable="canEdit" :locked="!connected" @show="showRegion" @insert="insert" @again="mark" />
        <PageTranscription ref="transcription" :work-id="workId" :pages="pages" :page="page" :number="at + 1" :editable="canEdit" :shown="panel" :found="found" @open="open" />
        <PageTours v-if="canEdit || tours.tours.tours.length" ref="list" :tours="tours" :pages="pages" :editable="canEdit" :locked="!connected" :view="viewNow" @start="startTour" @show="chooseStep" @insert="insertPlace" />
      </div>
    </div>
    <PageStrip v-if="canEdit || pages.length > 1" :class="{ 'work-pictures__strip--panel': panel, 'work-pictures__strip--tour': !!tours.now.value }" :pages="rows" :current="current" :editable="canEdit" :busy="locked" @open="open" @move="move" @add="add" />
    </div>
  </div>
</template>

<style scoped>
.work-pictures.work-pdf-pane { display: flex; flex-direction: column; }
.work-pictures__all { display: contents; }
.work-pictures__bar { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface); }
.work-pictures__group { display: inline-flex; align-items: center; gap: var(--space-xs); }
.work-pictures__where { margin-inline-start: auto; color: var(--text-secondary); font-size: var(--text-sm); white-space: nowrap; }
.work-pictures__zoom { min-width: 4.5em; justify-content: center; font-variant-numeric: tabular-nums; }
.work-pictures__note { flex: none; background: var(--surface); margin: 0; padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); color: var(--text-secondary); font-size: var(--text-sm); overflow-wrap: anywhere; }
.work-pictures__note--failed { color: var(--text-danger); }
.work-pictures__marking { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface-selected); }
.work-pictures__marking :deep(.prks-field) { flex: 0 1 28rem; margin: 0; }
.work-pictures__marking :deep(.prks-choice-group) { grid-auto-flow: row; grid-template-columns: repeat(auto-fit, minmax(6.75rem, 1fr)); }
.work-pictures__marking :deep(.prks-field__label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.work-pictures__hint { flex: 1 1 16rem; margin: 0; font-size: var(--text-sm); }
.work-pictures__body { display: flex; flex: 1 1 0; min-width: 0; min-height: 0; }
.work-pictures__panel { display: flex; flex: none; flex-direction: column; gap: var(--space-lg); box-sizing: border-box; width: clamp(260px, 36%, 380px); padding: var(--space-md); overflow-y: auto; background: var(--surface); border-inline-start: 1px solid var(--border); }
.work-pictures__column { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; min-height: 0; }
.work-pictures__stage { position: relative; flex: 1 1 0; min-height: 120px; background: var(--surface-muted); }
.work-pictures--over .work-pictures__stage { outline: 2px solid var(--accent); outline-offset: -2px; }
.work-pictures__view { position: absolute; inset: 0; }
.work-pictures__view--region :deep(*) { cursor: pointer; }
.work-pictures__view--marking :deep(*) { cursor: crosshair; }
.work-pictures__view:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.work-pictures__problem { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: var(--space-sm); padding: var(--space-md); background: var(--surface-muted); text-align: center; }
.work-pictures__problem p { max-width: 32rem; margin: 0; }
.work-pictures__place { max-width: 18rem; padding: var(--space-xs) var(--space-sm); color: var(--text-secondary); font-size: var(--text-sm); }
.work-pictures__all > :deep(.page-strip) { flex: none; background: var(--surface); border-top: 1px solid var(--border); }
@container prks-pdf-pane (max-width: 640px) {
  .work-pictures__body { flex-direction: column; }
  .work-pictures__panel { flex: 0 1 50%; width: 100%; border-inline-start: 0; border-block-start: 1px solid var(--border); }
  .work-pictures__body--marking > .work-pictures__panel { display: none; }
  .work-pictures__bar { column-gap: var(--space-sm); }
  .work-pictures__all > .work-pictures__strip--tour { display: none; }
  .work-pictures__word { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@container prks-pdf-pane (max-width: 420px) {
  .work-pictures__zoom-step { display: none; }
  .work-pictures__all > .work-pictures__strip--panel { display: none; }
}
</style>
