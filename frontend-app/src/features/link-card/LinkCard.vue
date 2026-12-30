<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot } from 'reka-ui'
import PrksButton from '../../components/PrksButton.vue'
import PrksStatusBadge from '../../components/PrksStatusBadge.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { expectPlaceInFile, followPlaceLink, placeOfLink } from '../places/open'
import { watchLinks, type OpenedLink } from './opener'
import { linkCardContent, linkTarget, similarRecords, type LinkCardContent, type SimilarRecord } from './records'

/** A read that takes longer than this shows the card at once and its content later. */
const READ_MS = 300

interface Card {
  title: string
  /** What stands in place of the record while there is none to show. */
  message: string
  content: LinkCardContent | null
  similar: SimilarRecord[]
  /** Where the buttons lead. */
  href: string
  busy?: boolean
}

const id = newDomId()
const opened = shallowRef<OpenedLink | null>(null)
const card = shallowRef<Card | null>(null)
const splitFits = ref(false)
const thumbFailed = ref(false)
const box = ref<HTMLElement | null>(null)
let read: AbortController | null = null
let pending: OpenedLink | null = null
/** The tooltip of a link would lie over its card. */
let tooltip: { link: HTMLElement; text: string } | null = null

const reference = computed(() => {
  const current = opened.value
  if (!current) return undefined
  return {
    contextElement: current.link,
    getBoundingClientRect: () => {
      // The preview makes its links again with each change of the text.
      if (!current.link.isConnected) void Promise.resolve().then(() => { if (opened.value === current) close() })
      // The height of the whole link keeps the card off its other lines.
      const all = current.link.getBoundingClientRect()
      const part = current.link.getClientRects()[current.fragment] ?? all
      return new DOMRect(part.left, all.top, part.width, all.height)
    },
  }
})

const text = (link: HTMLElement) => link.textContent.trim().replace(/^\[\[|\]\]$/g, '')

async function open(next: OpenedLink): Promise<void> {
  const target = linkTarget(next.link)
  if (!target) return
  read?.abort()
  const mine = read = new AbortController()
  pending = next
  const show = (value: Card) => {
    if (mine.signal.aborted) return
    pending = null
    if (!next.link.isConnected) return
    if (opened.value === next) {
      card.value = value
      return
    }
    // The user went on with Tab before the card was there.
    if (next.keyboard && document.activeElement !== next.link && !box.value?.contains(document.activeElement)) return mine.abort()
    card.value = value
    restoreTooltip()
    if (next.link.title) {
      tooltip = { link: next.link, text: next.link.title }
      next.link.removeAttribute('title')
    }
    opened.value = next
    splitFits.value = !!window.prksWorkspaceSplitFits?.()
    thumbFailed.value = false
    // A card that the mouse opened stays in the document; a new one takes the focus when it is ready.
    if (next.keyboard && box.value) focusCard()
  }
  const title = text(next.link)
  const href = next.link.getAttribute('href') ?? ''
  if ('typed' in target) {
    show({
      title: target.typed || title, message: next.link.title || t('linkCard.gone'), content: null, href,
      similar: href ? [] : similarRecords(next.link, target.typed),
    })
    return
  }
  const empty = { title, content: null, similar: [], href }
  const slow = setTimeout(() => show({ ...empty, message: t('linkCard.loading'), busy: true }), READ_MS)
  const found = await window.prksRecordPreview!(target.kind, target.id, mine.signal).catch(() => null)
  clearTimeout(slow)
  const content = found?.record ? linkCardContent(target.kind, found.record) : null
  if (content) show({ ...empty, title: content.title, message: '', content })
  else if (found?.gone) show({ ...empty, message: t('linkCard.gone'), href: '', similar: similarRecords(next.link, title) })
  else show({ ...empty, message: t('linkCard.unavailable') })
}

function restoreTooltip(): void {
  if (tooltip) tooltip.link.title = tooltip.text
  tooltip = null
}

const buttons = () => [...box.value?.querySelectorAll<HTMLElement>('button') ?? []]

function focusCard(): void {
  (buttons()[0] ?? box.value)?.focus()
}

/** The card stands at the end of the page, so Tab leaves it through its link. */
function onTab(event: KeyboardEvent): void {
  const edge = event.shiftKey ? buttons()[0] : buttons().at(-1)
  if (edge && event.target !== edge && event.target !== box.value) return
  close()
  if (event.shiftKey) event.preventDefault()
}

function onReady(event: Event): void {
  event.preventDefault()
  if (opened.value?.keyboard) focusCard()
}

/** The end of a long press puts the focus on the link. */
function onFocusOutside(event: CustomEvent<{ originalEvent: FocusEvent }>): void {
  if (event.detail.originalEvent.target === opened.value?.link) event.preventDefault()
}

function close(): void {
  read?.abort()
  pending = null
  const link = opened.value?.link
  const focused = !!box.value?.contains(document.activeElement)
  restoreTooltip()
  opened.value = null
  card.value = null
  if (focused && link?.isConnected) link.focus({ preventScroll: true })
}

function go(href: string, beside: boolean): void {
  const link = opened.value?.link
  const tabId = link && window.prksContextFromElement?.(link)?.tabId
  close()
  const own = link?.getAttribute('href') === href && placeOfLink(link)
  if (own && followPlaceLink(link, tabId) === 'shown') return
  if (own && !beside) expectPlaceInFile(link, tabId)
  window.prksNavigate?.(href, {
    target: beside ? 'tile' : 'current', ...(tabId ? { tabId } : {}),
    ...(own && beside ? { onTab: (tab: string) => { expectPlaceInFile(link, tab, true) } } : {}),
  })
}

let stop: (() => void) | undefined
onMounted(() => {
  stop = watchLinks({
    open: (next) => void open(next),
    close,
    shown: () => (pending ?? opened.value)?.link ?? null,
    card: () => box.value,
  })
  window.addEventListener('hashchange', close)
})
onBeforeUnmount(() => {
  stop?.()
  read?.abort()
  window.removeEventListener('hashchange', close)
})
</script>

<template>
  <PopoverRoot :open="!!opened" @update:open="(value: boolean) => { if (!value) close() }">
    <PopoverAnchor :reference="reference" />
    <PopoverPortal>
      <PopoverContent
        v-if="card"
        class="prks-link-card"
        side="bottom"
        align="start"
        :side-offset="6"
        :collision-padding="8"
        :aria-labelledby="`${id}-title`"
        data-prks-link-card
        @open-auto-focus="onReady"
        @close-auto-focus.prevent
        @focus-outside="onFocusOutside"
      >
        <div ref="box" class="prks-link-card__box" tabindex="-1" @keydown.tab="onTab" :aria-busy="card.busy || undefined">
          <img
            v-if="card.content?.thumb && !thumbFailed"
            class="prks-link-card__thumb"
            :src="card.content.thumb"
            alt=""
            @error="thumbFailed = true"
          />
          <div class="prks-link-card__body">
            <p v-if="card.content?.kicker" class="prks-link-card__kicker">{{ card.content.kicker }}</p>
            <p :id="`${id}-title`" class="prks-link-card__title" dir="auto">{{ card.title }}</p>
            <template v-if="card.content">
              <p v-if="card.content.credit" class="prks-link-card__line" dir="auto">{{ card.content.credit }}</p>
              <p v-if="card.content.text" class="prks-link-card__text" dir="auto">{{ card.content.text }}</p>
              <p v-if="card.content.status || card.content.facts" class="prks-link-card__facts">
                <PrksStatusBadge v-if="card.content.status" :status="card.content.status" />
                <span v-if="card.content.facts">{{ card.content.facts }}</span>
              </p>
            </template>
            <p v-else class="prks-link-card__line" role="status">{{ card.message }}</p>
            <template v-if="card.similar.length">
              <p :id="`${id}-similar`" class="prks-link-card__line">{{ t('linkCard.similar') }}</p>
              <ul class="prks-link-card__similar" :aria-labelledby="`${id}-similar`">
                <li v-for="row in card.similar" :key="row.href">
                  <button type="button" class="prks-link-card__name" dir="auto" @click="go(row.href, false)">{{ row.name }}</button>
                </li>
              </ul>
            </template>
            <div v-if="card.href" class="prks-link-card__actions">
              <PrksButton size="sm" @click="go(card.href, false)">{{ t('linkCard.open') }}</PrksButton>
              <PrksButton v-if="splitFits && !card.href.startsWith('#/search')" size="sm" @click="go(card.href, true)">{{ t('linkCard.openBeside') }}</PrksButton>
            </div>
          </div>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
