<script setup lang="ts">
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { arrangePages, PagesChanged, pictureSize, readPages, smallPictureUrl, type PageTurn, type PicturePage, type PictureSize } from '../../api/pictures'
import { coverChanged } from '../../components/work-card'
import { processingErrorMessage } from '../../api/processing-items'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { useConnected } from '../../components/use-connected'
import { newDomId } from '../../components/dom-id'
import { formatters, t, type LiveText } from '../../i18n'
import { readOnly } from '../library-role/role'
import { sayPlaceGone, shownPages } from '../places/open'
import type { SourcePlace } from '../places/place'
import { addPages, importSent, PAGES_MAX, PagesNotRead, PagesUnsure, pictureRefused, picturesOf } from './add'
import { moved, putPages, type WorkPictures } from './pages'
import PageStrip from './PageStrip.vue'
import { pictureView, type PictureView } from './viewer'

const props = defineProps<{
  workId: string
  pictures: WorkPictures
  /** The page of a followed link. */
  place?: SourcePlace | null
}>()

const { pages } = props.pictures
const pane = ref<HTMLElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const keysId = newDomId()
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

function firstPage(): number {
  if (props.place?.kind === 'page') return props.place.page <= pages.length ? props.place.page : 1
  if (!remembers()) return 1
  const left = window.prksReadingPlaces?.open(pages[0]!.asset_id, props.pictures.left)
  const there = left?.picture ? pages.findIndex((one) => one.asset_id === left.picture) + 1 : 0
  return there || (left && left.page <= pages.length ? left.page : 1)
}

/** Pages that are still on their way arrive after the pane closed. Nobody looks at them then. */
let closed = false

function open(id: string): void {
  if (closed || id === current.value) return
  current.value = id
  stood = at.value
  if (remembers()) window.prksReadingPlaces?.save(pages[0]!.asset_id, { page: at.value + 1, picture: id }, Date.now())
}
function step(by: number): void {
  const next = pages[at.value + by]
  if (next) open(next.asset_id)
}
function showPage(number: number): void {
  open(pages[number <= pages.length ? number - 1 : 0]!.asset_id)
  if (number > pages.length) sayShort(number)
}
function sayShort(number: number): void {
  sayPlaceGone({ kind: 'page', page: number }, t('pictures.short', { count: pages.length }))
}

// The picture

const view = shallowRef<PictureView | null>(null)
const zoom = ref(0)
const opening = ref(true)
const problem = shallowRef<LiveText | null>(null)
const size = shallowRef<PictureSize | null>(null)
const sizes = new Map<string, PictureSize>()
let asked = new AbortController()

async function showPicture(): Promise<void> {
  asked.abort()
  asked = new AbortController()
  const { signal } = asked
  const id = current.value
  opening.value = true
  problem.value = null
  try {
    size.value = sizes.get(id) ?? null
    if (!size.value) view.value?.clear()
    const found = size.value ?? await pictureSize(id, signal)
    if (signal.aborted) return
    sizes.set(id, found)
    const held = view.value ?? await pictureView(stage.value!, {
      zoomed: (ratio) => { zoom.value = ratio },
      failed: () => { problem.value = () => t('pictures.offline') },
    })
    if (signal.aborted) {
      if (held !== view.value) held.destroy()
      return
    }
    view.value = held
    size.value = found
    held.open(id, found, page.value.turn)
    opening.value = false
  } catch (error) {
    if (signal.aborted) return
    opening.value = false
    problem.value = error instanceof PrksApiError && error.status === 503 ? () => t('pictures.cannotShow') : requestFailureText(error, () => t('pictures.offline'))
  }
}
watch(current, showPicture)
watch(() => page.value.turn, (turn, before) => { if (turn !== before) view.value?.turn(turn) })
watch(connected, (now) => { if (now && problem.value) void showPicture() })

const percent = computed(() => zoom.value ? formatters().number(zoom.value, { style: 'percent', maximumFractionDigits: 0 }) : '')

function onKeydown(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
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

// Changes of the pages

const busy = ref(false)
const failure = shallowRef<LiveText | null>(null)
/** Pages were added, and the list does not show them yet. */
const unread = ref(false)
/** Pictures that are pages by now, or not: nothing else changes until the server tells. */
const unsure = shallowRef<PagesUnsure['sent'] | null>(null)
const working = shallowRef<LiveText | null>(null)
const canEdit = computed(() => !readOnly.value)
const waiting = computed(() => busy.value || !connected.value)
const locked = computed(() => waiting.value || !!unsure.value)

/** The copy for offline use still has the pages from before the change. */
function dropOlderCopy(): void {
  window.prksOfflineMarkEntityChanged?.('work', props.workId, { refill: true })
}

async function change(run: () => Promise<PicturePage[]>, explain: (error: unknown) => LiveText): Promise<boolean> {
  if (waiting.value) return false
  busy.value = true
  failure.value = null
  unread.value = false
  unsure.value = null
  try {
    putPages(props.workId, await run())
    dropOlderCopy()
    coverChanged(props.workId)
    window.prksMarkWorksBrowseChanged?.()
    return true
  } catch (error) {
    if (error instanceof PagesChanged) {
      if (error.now.length) putPages(props.workId, error.now)
      failure.value = () => t('pictures.changed')
    } else if (error instanceof PagesNotRead) {
      dropOlderCopy()
      unread.value = true
      failure.value = () => t('pictures.notRead')
    } else if (error instanceof PagesUnsure) {
      unsure.value = error.sent
      failure.value = () => t('pictures.unsure')
    } else failure.value = explain(error)
    return false
  } finally {
    busy.value = false
    working.value = null
  }
}

const arrange = async (next: PicturePage[]) => !locked.value && change(() => arrangePages(props.workId, [...pages], next), (error) => requestFailureText(error, () => t('pictures.notSaved')))

function turn(by: 90 | 270): void {
  const id = current.value
  void arrange(pages.map((one) => (one.asset_id === id ? { ...one, turn: (one.turn + by) % 360 as PageTurn } : one)))
}
function move(from: number, to: number): void {
  if (to >= 0 && to < pages.length) void arrange(moved(pages, from, to))
}
async function remove(): Promise<void> {
  const { asset_id: id, name } = page.value
  const confirmed = await window.prksConfirmDestructive?.({
    title: t('pictures.deleteTitle', { page: at.value + 1 }), message: t('pictures.deleteMessage', { name }), confirmLabel: t('pictures.deletePage'),
  })
  if (confirmed) await arrange(pages.filter((one) => one.asset_id !== id))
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
watch(connected, (now) => { if (now && (unread.value || unsure.value)) void askAgain() })

const notAdded = (name?: () => string | undefined) => (error: unknown): LiveText => {
  const reason = processingErrorMessage(error, t('pictures.notAdded'))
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
  return canEdit.value && !locked.value && !!event.dataTransfer?.types.includes('Files')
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

// The page menu

type Action = 'earlier' | 'later' | 'download' | 'delete'
const menuButton = ref<{ $el: HTMLElement } | null>(null)
const menuOpen = ref(false)
let chosen: Action | null = null
const entries = computed(() => [
  ...(canEdit.value && at.value > 0 ? [{ id: 'earlier', icon: 'arrow-left', label: t('pictures.earlier') }] : []),
  ...(canEdit.value && at.value < pages.length - 1 ? [{ id: 'later', icon: 'arrow-right', label: t('pictures.later') }] : []),
  { id: 'download', icon: 'download', label: t('pictures.download') },
  ...(canEdit.value && pages.length > 1 ? [{ id: 'delete', icon: 'trash', label: t('pictures.deletePage') }] : []),
] as { id: Action; icon: string; label: string }[])

function runChosen(event: Event): void {
  event.preventDefault()
  menuButton.value?.$el.focus()
  const action = chosen
  chosen = null
  if (action === 'earlier') move(at.value, at.value - 1)
  else if (action === 'later') move(at.value, at.value + 1)
  else if (action === 'delete') void remove()
  else if (action === 'download') download()
}
function download(): void {
  const link = document.createElement('a')
  link.href = page.value.url
  link.download = page.value.name
  link.click()
}

onMounted(() => {
  shownPages(pane.value!, { page: () => at.value + 1, show: showPage })
  if (props.place?.kind === 'page' && props.place.page > pages.length) sayShort(props.place.page)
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
    <div class="work-pictures__bar" role="toolbar" :aria-label="t('pictures.toolbar')">
      <span class="work-pictures__group">
        <PrksIconButton :label="t('pictures.zoomOut')" :title="t('pictures.zoomOut')" data-zoom-out @click="view?.zoomBy(1 / 1.4)"><PrksIcon name="minus" size="nav" /></PrksIconButton>
        <button type="button" class="prks-btn prks-btn--ghost prks-btn--sm work-pictures__zoom" data-zoom :aria-label="t('pictures.fullSize', { zoom: percent })" :title="t('pictures.fullSizeTitle')" @click="view?.fullSize()">{{ percent }}</button>
        <PrksIconButton :label="t('pictures.zoomIn')" :title="t('pictures.zoomIn')" data-zoom-in @click="view?.zoomBy(1.4)"><PrksIcon name="plus" size="nav" /></PrksIconButton>
        <PrksIconButton :label="t('pictures.fit')" :title="t('pictures.fit')" data-fit @click="view?.fit()"><PrksIcon name="maximize" size="nav" /></PrksIconButton>
      </span>
      <span v-if="canEdit" class="work-pictures__group" data-prks-edit>
        <PrksIconButton :label="t('pictures.turnLeft')" :title="t('pictures.turnLeft')" :disabled="locked" data-turn-left @click="turn(270)"><PrksIcon name="rotate-ccw" size="nav" /></PrksIconButton>
        <PrksIconButton :label="t('pictures.turnRight')" :title="t('pictures.turnRight')" :disabled="locked" data-turn-right @click="turn(90)"><PrksIcon name="rotate-cw" size="nav" /></PrksIconButton>
      </span>
      <span class="work-pictures__group work-pictures__where">
        <PrksIconButton :label="t('pictures.previous')" :title="t('pictures.previous')" :disabled="at === 0" @click="step(-1)"><PrksIcon name="chevron-left" size="nav" /></PrksIconButton>
        <span role="status" data-page-now>{{ t('pictures.pageOf', { page: at + 1, count: pages.length }) }}</span>
        <PrksIconButton :label="t('pictures.next')" :title="t('pictures.next')" :disabled="at === pages.length - 1" @click="step(1)"><PrksIcon name="chevron-right" size="nav" /></PrksIconButton>
        <DropdownMenuRoot v-model:open="menuOpen" :modal="false">
          <DropdownMenuTrigger as-child>
            <PrksIconButton ref="menuButton" :label="t('pictures.menu')" :title="t('pictures.menu')" data-page-menu><PrksIcon name="ellipsis" size="nav" /></PrksIconButton>
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent class="prks-workspace-menu" side="bottom" align="end" :collision-padding="8" loop @close-auto-focus="runChosen">
              <DropdownMenuItem
                v-for="entry in entries" :key="entry.id" as="button" type="button" class="prks-workspace-menu__item"
                :disabled="locked && entry.id !== 'download'" :data-page-action="entry.id" @select="chosen = entry.id"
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
    <p v-if="size && size.frames > 1" class="work-pictures__note" data-frames>{{ t('pictures.frames', { count: size.frames }) }}</p>
    <div class="work-pictures__stage">
      <div
        ref="stage" class="work-pictures__view" tabindex="0" role="group" data-picture-view
        :aria-label="t('pictures.pageNamed', { page: at + 1, name: page.name })" :aria-describedby="keysId" :aria-busy="opening ? 'true' : undefined"
        @keydown="onKeydown"
      ></div>
      <p :id="keysId" class="prks-sr-only">{{ t('pictures.keys') }}</p>
      <div v-if="problem" class="work-pictures__problem" role="alert">
        <p>{{ problem() }}</p>
        <PrksButton size="sm" @click="showPicture">{{ t('common.action.retry') }}</PrksButton>
      </div>
    </div>
    <PageStrip v-if="canEdit || pages.length > 1" :pages="rows" :current="current" :editable="canEdit" :busy="locked" @open="open" @move="move" @add="add" />
  </div>
</template>

<style scoped>
.work-pictures.work-pdf-pane { display: flex; flex-direction: column; background: var(--surface); }
.work-pictures__bar { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); }
.work-pictures__group { display: inline-flex; align-items: center; gap: var(--space-xs); }
.work-pictures__where { margin-inline-start: auto; color: var(--text-secondary); font-size: var(--text-sm); white-space: nowrap; }
.work-pictures__zoom { min-width: 4.5em; justify-content: center; font-variant-numeric: tabular-nums; }
.work-pictures__note { flex: none; margin: 0; padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); color: var(--text-secondary); font-size: var(--text-sm); overflow-wrap: anywhere; }
.work-pictures__note--failed { color: var(--text-danger); }
.work-pictures__stage { position: relative; flex: 1 1 0; min-height: 120px; background: var(--surface-muted); }
.work-pictures--over .work-pictures__stage { outline: 2px solid var(--accent); outline-offset: -2px; }
.work-pictures__view { position: absolute; inset: 0; }
.work-pictures__view:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.work-pictures__problem { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: var(--space-sm); padding: var(--space-md); background: var(--surface-muted); text-align: center; }
.work-pictures__problem p { max-width: 32rem; margin: 0; }
.work-pictures > :deep(.page-strip) { flex: none; border-top: 1px solid var(--border); }
</style>
