<script setup lang="ts">
import { useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowReactive, watch, type ComponentPublicInstance } from 'vue'
import { formatters, t } from '../../i18n'
import type { PlainMessageKey } from '../../i18n'
import { parseServerInstant } from '../../domain/server-time'
import { readOnly } from '../library-role/role'
import { layoutCards, routeLines } from './comment-layout'
import { dockCommentBox, showCommentMargin, type CommentMargin, type MarginComment } from './comment-margin'
import HighlightChip from './HighlightChip.vue'
import { meaningById } from './highlight-meanings'
import { assessAnnotationCommentLeave } from './pdf-annotation-popup'

const props = defineProps<{ margin: CommentMargin; tabId: string }>()

/** The line from the page meets a card at the middle of its first row. */
const ROW_MIDDLE = 22
const CARD_LEFT = 24
/** A card starts above its text, so that the line rises to it. */
const LIFT = 28

const TYPES: Readonly<Record<number, PlainMessageKey>> = {
  9: 'work.annotations.type.highlight',
  10: 'work.annotations.type.underline',
  11: 'work.annotations.type.squiggly',
  12: 'work.annotations.type.strike',
  15: 'work.annotations.type.ink',
}

const area = ref<HTMLElement | null>(null)
const lines = ref<SVGSVGElement | null>(null)
const cards = shallowReactive(new Map<string, HTMLElement>())
const shown = computed(() => props.margin.comments.filter(({ id, comment }) => comment || id === props.margin.editing))

function keepCard(id: string, element: Element | ComponentPublicInstance | null): void {
  if (element instanceof HTMLElement) cards.set(id, element)
  else cards.delete(id)
}

function nameOf(comment: MarginComment): string {
  return meaningById(comment.highlight.meaning)?.name ?? t(TYPES[comment.type] ?? 'work.annotations.type.comment')
}

function dateOf(comment: MarginComment): string {
  const { changed } = comment
  const at = changed instanceof Date ? changed : parseServerInstant(changed)
  return at ? formatters().date(at) : ''
}

let viewport: HTMLElement | null = null
/** How far cards that make room for others hang above and below the column, and how far they are moved up. */
let above = 0
let below = 0
let moved = 0
/** The comment whose card was pressed last. */
let opened = ''
let height = 0
/** From the page area to this margin. */
let offset = { x: 0, y: 0 }
const heights = new Map<string, number>()

function measure(): void {
  if (!area.value) return
  const box = area.value.getBoundingClientRect()
  height = box.height
  area.value.style.setProperty('--comment-margin-height', `${height}px`)
  const pages = viewport?.getBoundingClientRect()
  if (pages) offset = { x: pages.right - box.left, y: pages.top - box.top }
  heights.clear()
  for (const [id, card] of cards) heights.set(id, card.offsetHeight)
  place()
}

/** Runs in the frame in which the pages move, so it reads nothing from the layout. */
function place(): void {
  const { editing, selectedId } = props.margin
  const focused = editing || selectedId
  // A comment that nobody can edit here has no box: its card is the only place to read it.
  const whole = editing || (readOnly.value || opened === selectedId ? selectedId : '')
  const places = props.margin.places.filter(({ annotation }) => heights.has(annotation.id))
  const wanted = places.map(({ annotation: { id }, top, end }) => {
    const card = heights.get(id)!
    // At the start of a file nothing can scroll a card back into view.
    const at = top + offset.y - Math.min(LIFT, Math.max(0, top + offset.y - 4))
    // The open comment stays whole in view for as long as its text is.
    const inView = id === whole && end + offset.y > 0 && at < height
    return { id, height: card, top: inView ? Math.max(0, Math.min(at, height - card)) : at }
  })
  const free = layoutCards(wanted, focused)
  const inColumn = ({ top, height: card }: (typeof wanted)[number]) => top < height && top + card > 0
  below = Math.max(0, ...wanted.map((card, index) => (inColumn(card) && free[index]! > card.top ? free[index]! + card.height - height : 0)))
  above = Math.max(0, ...wanted.map((card, index) => (inColumn(card) && free[index]! < card.top ? -free[index]! : 0)))
  moved = Math.max(-above, Math.min(moved, below))
  const tops = free.map((top) => top - moved)
  const ways = routeLines(places.map(({ lane }, index) => ({ from: lane + offset.y, to: tops[index]! + ROW_MIDDLE })), offset.x, CARD_LEFT)
  places.forEach(({ annotation: { id } }, index) => {
    const top = tops[index]!
    const card = cards.get(id)
    if (card) card.style.transform = `translateY(${top}px)`
    const line = lines.value?.querySelector(`[data-line="${CSS.escape(id)}"]`)
    line?.setAttribute('d', ways[index]!)
  })
}

const hide = showCommentMargin(props.margin, () => place())

useResizeObserver(computed(() => [area.value, ...cards.values()]), measure)

watch(() => props.margin.viewer, () => {
  viewport = area.value?.closest('.work-workspace')?.querySelector<HTMLElement>('.prks-pdf-viewport') ?? null
  measure()
}, { flush: 'post' })
watch(() => [props.margin.viewer, props.margin.editing] as const, ([reader, id], before) => {
  if (before?.[0] !== reader) before?.[0]?.writeComment('')
  reader?.writeComment(id)
}, { immediate: true })
onBeforeUnmount(() => props.margin.viewer?.writeComment(''))
watch([shown, () => props.margin.editing], ([, editing], [, before]) => {
  if (editing !== before) moved = 0
  measure()
}, { flush: 'post' })

onMounted(() => {
  viewport = area.value?.closest('.work-workspace')?.querySelector<HTMLElement>('.prks-pdf-viewport') ?? null
  measure()
})
onBeforeUnmount(hide)

/** The marked text, for a reader that cannot see which line leads to the card. */
const marked = shallowReactive(new Map<string, string>())
const markedKey = (comment: MarginComment) => `${comment.id}:${comment.page}:${comment.rects.join()}`
watch(shown, (comments) => {
  const { viewer } = props.margin
  for (const comment of comments) {
    const key = markedKey(comment)
    if (!viewer || marked.has(key) || !comment.rects.length) continue
    marked.set(key, '')
    viewer.readTextUnder(comment.page - 1, comment.rects).then(
      (text) => marked.set(key, text.trim()),
      () => marked.delete(key),
    )
  }
}, { immediate: true })

async function open(comment: MarginComment): Promise<void> {
  if (await assessAnnotationCommentLeave({ tabId: props.tabId })) return
  opened = comment.id
  props.margin.viewer?.selectAnnotation(comment.id)
}

// The comment box took the place of the card that opened it, so that card is new.
watch(() => props.margin.editing, async (now, before) => {
  if (now || !before || before !== opened) return
  opened = ''
  await nextTick()
  cards.get(before)?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
}, { flush: 'post' })

/** Moves the cards that hang above or below the column, and returns the way that is left for the pages. */
function moveCards(way: number, from = -above, to = below): number {
  const before = moved
  moved = Math.max(from, Math.min(to, moved + way))
  if (moved === before) return way
  place()
  return way - (moved - before)
}

function reveal(event: FocusEvent, id: string): void {
  const target = event.target
  if (id === props.margin.editing) {
    moved = 0
    place()
    return
  }
  if (!(target instanceof HTMLElement) || !target.matches('button.work-comment:focus-visible')) return
  const box = cards.get(id)?.getBoundingClientRect()
  const top = area.value?.getBoundingClientRect().top
  if (!box || top === undefined) return
  const start = box.top - top
  const over = start + box.height - height
  const way = start < 0 || box.height > height ? start : Math.max(0, over)
  const left = way && moveCards(way)
  if (left) props.margin.viewer?.scrollBy(0, left)
}

function wheel(event: WheelEvent): void {
  if (event.ctrlKey) return
  // A long comment in its box scrolls first, to its end.
  const inner = event.target instanceof Element ? event.target.closest<HTMLElement>('textarea, .pdf-annotation-popup, .work-comment') : null
  for (let box = inner; box && box !== area.value; box = box.parentElement) {
    const left = event.deltaY < 0 ? box.scrollTop : event.deltaY > 0 ? box.scrollHeight - box.clientHeight - box.scrollTop : 0
    // Zoom leaves parts of a pixel at the end.
    if (left >= 1 && !['visible', 'clip', 'hidden'].includes(getComputedStyle(box).overflowY)) return
  }
  event.preventDefault()
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? height : 1
  const way = event.deltaY * unit
  // The box that is open stays in view: the wheel only takes back what the keyboard moved.
  const left = props.margin.editing ? moveCards(way, Math.min(0, moved), Math.max(0, moved)) : moveCards(way)
  props.margin.viewer?.scrollBy(event.deltaX * unit, left)
}

let dockedAt = ''
function dockAt(id: string, element: Element | ComponentPublicInstance | null): void {
  if (element instanceof HTMLElement) {
    dockedAt = id
    dockCommentBox(props.margin, element)
  } else if (dockedAt === id) {
    // Vue takes the old place down after it made the new one.
    dockedAt = ''
    dockCommentBox(props.margin, null)
  }
}
</script>

<template>
  <div ref="area" class="work-comments" data-prks-role="work-comments" @wheel="wheel">
    <svg ref="lines" class="work-comments__lines" aria-hidden="true">
      <path
        v-for="comment in shown"
        :key="comment.id"
        :data-line="comment.id"
        :data-selected="comment.id === margin.selectedId || undefined"
        :style="{ '--comment-ink': comment.ink, '--comment-color': comment.highlight.color }"
      />
    </svg>
    <ul v-if="shown.length" class="work-comments__list" role="list" :aria-label="t('work.comments.list')">
      <li
        v-for="comment in shown"
        :key="comment.id"
        :ref="(element) => keepCard(comment.id, element)"
        @focusin="reveal($event, comment.id)"
      >
        <div v-if="comment.id === margin.editing" :ref="(element) => dockAt(comment.id, element)" />
        <button
          v-else
          type="button"
          class="work-comment"
          :style="{ '--comment-ink': comment.ink, '--comment-color': comment.highlight.color }"
          :aria-current="comment.id === margin.selectedId ? 'true' : undefined"
          @click="open(comment)"
        >
          <span v-if="marked.get(markedKey(comment))" class="prks-sr-only">{{ t('work.comments.marked', { text: marked.get(markedKey(comment)) ?? '' }) }}</span>
          <span class="work-comment__head">
            <HighlightChip :color="comment.highlight.color" :ink="comment.ink" :icon="meaningById(comment.highlight.meaning)?.icon" />
            <span class="work-comment__name">{{ nameOf(comment) }}</span>
            <span class="work-comment__date">{{ dateOf(comment) }}</span>
          </span>
          <span class="work-comment__text">{{ comment.comment }}</span>
        </button>
      </li>
    </ul>
    <p v-else class="work-comments__empty">
      {{ t('work.comments.none') }}
      <template v-if="!readOnly">{{ t('work.comments.write') }}</template>
    </p>
  </div>
</template>

<style scoped>
/* The lines come from the pages across the split handle, so only the height cuts. */
.work-comments {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow-x: visible;
  overflow-y: clip;
  background: var(--surface-muted);
}
.work-comments__lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
.work-comments__lines path {
  fill: none;
  stroke: var(--comment-ink);
  stroke-width: 1.5;
  stroke-linejoin: round;
}
.work-comments__lines path[data-selected] { stroke-width: 2.5; }
.work-comments__list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.work-comments__list > li {
  position: absolute;
  top: 0;
  right: var(--space-sm);
  left: 24px;
}
.work-comments__empty {
  margin: 0;
  padding: var(--space-md);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.work-comment {
  display: block;
  width: 100%;
  padding: var(--space-sm);
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  background: var(--surface);
  border: 1px solid var(--border);
  border-left: 4px solid var(--comment-ink);
  cursor: pointer;
}
/* On the dark column the color itself is the clear one. */
:root[data-theme="dark"] .work-comments__lines path { stroke: var(--comment-color); }
:root[data-theme="dark"] .work-comment { border-left-color: var(--comment-color); }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .work-comments__lines path { stroke: var(--comment-color); }
  :root:not([data-theme="light"]) .work-comment { border-left-color: var(--comment-color); }
}
.work-comment:hover { background: linear-gradient(var(--hover-overlay), var(--hover-overlay)) var(--surface); }
.work-comment[aria-current] {
  max-height: var(--comment-margin-height);
  overflow-y: auto;
  box-shadow: var(--shadow-md);
}
.work-comment:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.work-comment__head {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin-bottom: var(--space-xs);
  font-size: var(--text-sm);
}
.work-comment__name {
  min-width: 0;
  font-weight: var(--weight-semibold);
  overflow-wrap: anywhere;
}
.work-comment__date {
  margin-left: auto;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.work-comment__text {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 10;
  font-size: var(--text-sm);
  line-height: 1.5;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.work-comment[aria-current] .work-comment__text { -webkit-line-clamp: none; }
</style>
