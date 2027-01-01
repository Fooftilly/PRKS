import { t } from '../../i18n'
import { parseRoute } from '../../routing/route-model'
import { ExpectedPlaces } from '../../route-surface/expected-places'
import type { NoteOwner } from '../work/notes-freshness'
import { closeFile, heldFiles, openFile, revealFile, shownFile } from '../more-files/files'
import { iconOf } from '../more-files/kinds'
import { clock, parsePlace, placeLabel, type SourcePlace } from './place'

export interface PlaceInFile {
  readonly ownerId: string
  readonly place: SourcePlace
}

type Kind = SourcePlace['kind']
export type PagePlace = Extract<SourcePlace, { kind: 'page' }>
export type TextPlace = Extract<SourcePlace, { kind: 'text' }>
export type TourPlace = Extract<SourcePlace, { kind: 'tour' }>
export type TimePlace = Extract<SourcePlace, { kind: 'time' }>
type PlaceOwner = NoteOwner & { tabId?: unknown }

/** A video or a recording on a page of PRKS, for the notes beside it. */
export interface ShownVideo {
  /** The site whose player never tells its time, or ''. */
  silentSite(): string
  time(): number | null
  show(place: TimePlace): void
}

/** The same for the pages of a source of pictures. */
export interface ShownPages {
  /** The open page, with the region that is selected on it and its number, or its name when it is a place on a map; or a tour and its title. */
  place(): { readonly place: PagePlace | TourPlace; readonly region: number | string }
  /** The other picture of a comparison, which can be of another file. */
  beside?(): { readonly workId: string; readonly title: string; readonly place: PagePlace; show(place: PagePlace): void } | null
  show(place: PagePlace | TourPlace): void
}

/** The same for the text of an e-book. */
export interface ShownText {
  /** Where the reader stands, and the printed page or the chapter there. Null while the book opens. */
  place(): { readonly place: TextPlace; readonly label: string } | null
  show(place: TextPlace): void
}

const texts = new WeakMap<Element, ShownText>()
const videos = new WeakMap<Element, ShownVideo>()
const pictures = new WeakMap<Element, ShownPages>()
const waiting: Record<Kind, ExpectedPlaces<PlaceInFile>> = { page: new ExpectedPlaces(), time: new ExpectedPlaces(), file: new ExpectedPlaces(), text: new ExpectedPlaces(), tour: new ExpectedPlaces() }

export function shownVideo(pane: Element, video: ShownVideo): void {
  videos.set(pane, video)
}

export function shownPages(pane: Element, pages: ShownPages): void {
  pictures.set(pane, pages)
}

export function shownText(pane: Element, text: ShownText): void {
  texts.set(pane, text)
}

export function placeOfLink(link: HTMLElement): PlaceInFile | null {
  const place = parsePlace(link.dataset.prksPlace ?? '')
  const route = place && parseRoute(link.getAttribute('href') ?? '')
  return route?.name === 'work' ? { ownerId: route.params.workId, place } as PlaceInFile : null
}

/** The workspace follows a link, in this tab. `waits`: a tab in the background. */
export function expectPlaceInFile(link: HTMLElement, tabId?: string | null, waits = false): void {
  const target = placeOfLink(link)
  for (const kind of ['page', 'time', 'file', 'text', 'tour'] as const) {
    waiting[kind].followed(target?.place.kind === kind ? target : null, tabId, waits)
  }
}

/** The file of a followed link was merged into another one, which opens instead. */
export function movePlaceToMergedFile(from: string, to: string, tabId: string): void {
  for (const places of Object.values(waiting)) places.moved(from, to, tabId)
}

export function sayPlaceGone(place: SourcePlace, reason: string): void {
  void window.prksAlertMessage?.(reason, t('places.gone', { place: placeLabel(place) }))
}

/** Shows a further file of a source in the pane that has the source. */
export function showFurtherFile(tabId: string, workId: string, place: Extract<SourcePlace, { kind: 'file' }>): void {
  const held = heldFiles(workId)
  if (held?.files.some((one) => one.asset_id === place.file)) return openFile(tabId, workId, place.file)
  closeFile(tabId)
  if (held?.main !== place.file) sayPlaceGone(place, t('places.noFile'))
}

export function sayNotInFile(place: SourcePlace): void {
  sayPlaceGone(place, place.kind === 'page' ? t('places.noPdf') : place.kind === 'text' ? t('places.noBook') : place.kind === 'tour' ? t('places.noPictures') : t('places.noVideo'))
}

/** The end of a span is a whole second, so it can be after the last part of one. */
export const hasTime = (length: number, place: TimePlace): boolean => place.from < length && (place.to ?? 0) <= Math.ceil(length)

export function sayTimeTooLate(place: SourcePlace, length: number): void {
  sayPlaceGone(place, t('places.shortTime', { length: clock(length) }))
}

/** The player of this site starts each video from the beginning. */
export function saySiteHasNoStart(place: SourcePlace, site: string): void {
  void window.prksAlertMessage?.(t('places.siteStart', { site, place: placeLabel(place) }), t('places.siteStartTitle', { place: placeLabel(place) }))
}

/** For the PDF that opens in this tab: the page, from 1. */
export function takePageOnOpen(workId: string, tabId: string): number | null {
  const place = waiting.page.take(workId, tabId)?.place
  return place?.kind === 'page' ? place.page : null
}

/** For a file that opens in this tab: where its video starts. A place that this file cannot have is told. */
export function takePlaceOnOpen(workId: string, tabId: string, file: 'pdf' | 'video' | 'pictures' | 'book' | 'other'): SourcePlace | null {
  const further = waiting.file.take(workId, tabId)?.place
  if (further) return further
  const time = waiting.time.take(workId, tabId)?.place
  const page = file === 'pdf' ? undefined : waiting.page.take(workId, tabId)?.place
  const text = waiting.text.take(workId, tabId)?.place
  if (text && file === 'book') return text
  const tour = waiting.tour.take(workId, tabId)?.place
  if (tour && file === 'pictures') return tour
  const lost = text ?? tour ?? (file === 'pictures' ? undefined : page) ?? (file === 'video' ? undefined : time)
  if (lost) {
    // Not the page that the reader left.
    if (file === 'pdf') waiting.page.followed({ ownerId: workId, place: { kind: 'page', page: 1 } }, tabId)
    sayNotInFile(lost)
  }
  return (file === 'video' ? time : file === 'pictures' ? page : null) ?? null
}

const pane = (owner: PlaceOwner) => {
  const root = owner.root
  return root && 'querySelector' in root ? (root as Element).querySelector<HTMLElement>('.work-pdf-pane') : null
}
const onScreen = (owner: PlaceOwner) => {
  const root = owner.root
  return root instanceof HTMLElement && root.getClientRects().length > 0
}

/** The panes that show a file, the one of `first` before the others. */
function filePanes(first?: string | null): { owner: PlaceOwner; workId: string }[] {
  const found: { owner: PlaceOwner; workId: string }[] = []
  window.prksForEachLiveTabContext?.((owner: PlaceOwner) => {
    const workId = owner.getEntity?.('work')?.id
    if (workId == null || !pane(owner) || !onScreen(owner)) return
    const row = { owner, workId: String(workId) }
    if (first && String(owner.tabId) === first) found.unshift(row)
    else found.push(row)
  })
  return found
}

/** False for a file without a PDF. A PDF that still opens takes the page of the newest link. */
function showPage(owner: PlaceOwner, workId: string, page: number): boolean {
  if (window.prksShowPdfPage?.(owner, page)) return true
  if (owner.getResource?.('pdf') || !pane(owner)?.querySelector('[data-prks-role="pdf-viewer"]')) return false
  waiting.page.followed({ ownerId: workId, place: { kind: 'page', page } }, String(owner.tabId))
  return true
}

function show(owner: PlaceOwner, workId: string, place: SourcePlace): void {
  revealFile(pane(owner)?.closest('.work-workspace'))
  if (place.kind === 'file') return showFurtherFile(String(owner.tabId), workId, place)
  closeFile(String(owner.tabId), () => showInMain(owner, workId, place))
}

function showInMain(owner: PlaceOwner, workId: string, place: SourcePlace): void {
  const video = videos.get(pane(owner)!)
  const pages = pictures.get(pane(owner)!)
  const text = texts.get(pane(owner)!)
  if (place.kind === 'text' && text) return text.show(place)
  if (place.kind === 'time' && video) return video.show(place)
  if ((place.kind === 'page' || place.kind === 'tour') && pages) return pages.show(place)
  if (place.kind === 'page' && showPage(owner, workId, place.page)) return
  if (text) return sayNotInFile(place)
  if (video) video.show({ kind: 'time', from: 0 })
  else showPage(owner, workId, 1)
  sayNotInFile(place)
}

/** How a click on a link to a place goes: `shown` when a pane has the file, `beside` when there is room, else in this tab. */
export function followPlaceLink(link: HTMLElement, tabId?: string | null): 'shown' | 'beside' | 'here' | null {
  const target = placeOfLink(link)
  if (!target) return null
  const shown = filePanes(tabId).find((row) => row.workId === target.ownerId)
  if (!shown && target.place.kind === 'page') {
    const beside = filePanes(tabId).filter(({ owner, workId }) => !shownFile(String(owner.tabId), workId))
      .map(({ owner }) => ({ owner, other: pictures.get(pane(owner)!)?.beside?.() })).find(({ other }) => other?.workId === target.ownerId)
    if (beside?.other) {
      revealFile(pane(beside.owner)?.closest('.work-workspace'))
      beside.other.show(target.place)
      return 'shown'
    }
  }
  if (!shown) return window.prksWorkspacePaneFits?.() ? 'beside' : 'here'
  show(shown.owner, shown.workId, target.place)
  return 'shown'
}

export interface OpenPlace {
  readonly workId: string
  /** The name of the file; empty for the file of the note. */
  readonly title: string
  readonly place: SourcePlace | null
  readonly label: string
  readonly icon: string
}

/** Where each file on the screen stands now, the file of the note first. */
export function openPlaces(tabId: string): OpenPlace[] {
  return filePanes(tabId).flatMap(({ owner, workId }): OpenPlace[] => {
    const own = String(owner.tabId) === tabId
    const title = own ? '' : String((owner.getEntity?.('work') as { title?: unknown } | null)?.title ?? '')
    const further = shownFile(String(owner.tabId), workId)
    if (further) return [{ workId, title, place: { kind: 'file', file: further.asset_id }, label: further.name, icon: iconOf(further) }]
    const video = videos.get(pane(owner)!)
    if (video) {
      const time = video.time()
      const place = time === null ? null : { kind: 'time', from: Math.floor(time) } as const
      const site = video.silentSite()
      const label = place ? placeLabel(place) : site ? t('places.siteTime', { site }) : t('places.noTime')
      return [{ workId, title, place, label, icon: 'play' }]
    }
    const text = texts.get(pane(owner)!)
    if (text) {
      const now = text.place()
      return now ? [{ workId, title, ...now, icon: 'book-open' }] : []
    }
    const shown = pictures.get(pane(owner)!)
    if (shown) {
      const { place, region } = shown.place()
      const other = shown.beside?.()
      return [
        { workId, title, place, label: placeLabel(place, '', region), icon: place.kind === 'tour' ? 'route' : !place.region ? 'file' : typeof region === 'string' ? 'map-pin' : 'square-dashed' },
        ...(other ? [{ workId: other.workId, place: other.place, title: other.workId === workId ? title : other.title, label: placeLabel(other.place), icon: 'file' }] : []),
      ]
    }
    const page = window.prksPdfPageNow?.(owner)
    if (page === undefined || page === null) return []
    const place = { kind: 'page', page: page.page } as const
    return [{ workId, title, place, label: placeLabel(place, page.label), icon: 'file' }]
  })
}
