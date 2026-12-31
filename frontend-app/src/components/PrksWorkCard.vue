<script setup lang="ts">
import { joinFacts } from '../i18n/bidi'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { newDomId } from './dom-id'
import PrksIcon from './PrksIcon.vue'
import PrksDocType from './PrksDocType.vue'
import PrksDrawnCover from './PrksDrawnCover.vue'
import PrksStatusBadge from './PrksStatusBadge.vue'
import PrksIconButton from './PrksIconButton.vue'
import { formatters, t } from '../i18n'
import { folderDrag, useFileDrag } from '../features/folder-drag/folder-drag'
import { openWorkPreview } from './work-preview'
import { keepsBrowserMenu, onHold, workMenu, type WorkMenuRequest } from './work-menu'
import { workFormat } from '../domain/work-format'
import {
  WORK_THUMB_PLACEHOLDER,
  workCardCreditText,
  workCardEmptyThumbTitle,
  workCardFormatLabel,
  workCardHasPdf,
  workCardHref,
  workCardId,
  workCardIsVideoKind,
  workCardResolvedThumbPage,
  workCardStatus,
  workCardThumbUrl,
  workCardTitle,
  workCardYearPlain,
  workCreditName,
  type PrksWorkCardOptions,
  type PrksWorkCardWork,
} from './work-card'

const props = defineProps<{
  work: PrksWorkCardWork
  options?: PrksWorkCardOptions
}>()

/** `context` takes the place of the subtitle. */
const slots = defineSlots<{ context?(): unknown }>()

const options = computed(() => props.options || {})
const title = computed(() => workCardTitle(props.work))
const workId = computed(() => workCardId(props.work))
const href = computed(() => workCardHref(props.work))
const status = computed(() => workCardStatus(props.work))
const credit = computed(() => options.value.credit ?? workCardCreditText(props.work))
const year = computed(() => workCardYearPlain(props.work))
const meta = computed(() => joinFacts([credit.value, year.value]))
const subtitle = computed(() => {
  const raw = options.value.subtitle
  return raw != null ? String(raw) : ''
})
const id = newDomId()
/** The visible facts of the card, for the description of its link: the title alone is the name. */
const facts = computed(() => [
  meta.value && 'meta', status.value && 'status', !options.value.hideDocTypeBadge && 'type', 'format', (subtitle.value || slots.context) && 'context', moreFiles.value && 'files',
].filter(Boolean).map((part) => `${id}-${part}`).join(' ') || undefined)
const formatLabel = computed(() => workCardFormatLabel(props.work))
const moreFiles = computed(() => Number(props.work.more_file_count) || 0)
const isVideoKind = computed(() => workCardIsVideoKind(props.work))
const drawn = computed(() => ({
  title: title.value,
  type: String(props.work.doc_type ?? ''),
  credit: joinFacts([options.value.credit ?? workCreditName(props.work), year.value]),
  video: isVideoKind.value,
  noFile: ['none', 'paper'].includes(workFormat(props.work)),
}))
const thumbKindClass = computed(() => (isVideoKind.value ? 'work-card__thumb--video' : 'work-card__thumb--pdf'))
const thumbSrc = computed(() => workCardThumbUrl(props.work, options.value))
const thumbPage = computed(() =>
  thumbSrc.value && !isVideoKind.value ? String(workCardResolvedThumbPage(props.work, options.value)) : '',
)
const emptyTitle = computed(() => workCardEmptyThumbTitle(props.work, options.value))

watch(
  () => [workId.value, thumbSrc.value] as const,
  ([id, src]) => {
    if (!id || !src) return
    window.prksRegisterWorkThumbUrl?.(id, src)
  },
  { immediate: true },
)

const card = ref<HTMLElement | null>(null)
const link = ref<HTMLElement | null>(null)
useFileDrag(link, () => ({ id: workId.value, title: title.value }))

/** Opens the preview, unless Select mode is on or the thumbnail could not load. */
function preview(returnFocus: HTMLElement): boolean {
  if (!card.value || !thumbSrc.value || window.prksWorkSelectionIsActive?.()) return false
  if (card.value.querySelector('.work-card__thumb--error')) return false
  return openWorkPreview({
    title: title.value,
    href: href.value,
    src: thumbSrc.value,
    page: workCardHasPdf(props.work) ? thumbPage.value : '',
    card: card.value,
    tabId: card.value.closest<HTMLElement>('.prks-tile')?.dataset.prksTabId,
  }, returnFocus)
}

const menuButton = ref<{ $el: HTMLElement } | null>(null)
const menuShown = computed(() => !!card.value && workMenu.value?.card === card.value)
/** A press on the button of an open menu closes the menu. The click after it does not open it again. */
let closing = false

function openMenu(at?: WorkMenuRequest['at']): void {
  if (!card.value || !href.value || window.prksWorkSelectionIsActive?.()) return
  workMenu.value = {
    id: workId.value, title: title.value, href: href.value, status: status.value,
    work: props.work, card: card.value, at: at ?? menuButton.value?.$el ?? card.value,
  }
}

onBeforeUnmount(() => { if (menuShown.value) workMenu.value = null })

function onMenuButton(): void {
  if (closing) workMenu.value = null
  else openMenu()
  closing = false
}

function onContextMenu(event: MouseEvent): void {
  if (keepsBrowserMenu(event) || window.prksWorkSelectionIsActive?.()) return
  event.preventDefault()
  if (!menuShown.value) openMenu({ getBoundingClientRect: () => new DOMRect(event.clientX, event.clientY, 0, 0) })
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    if (window.prksWorkSelectionIsActive?.()) return
    event.preventDefault()
    openMenu()
    return
  }
  onPreviewKey(event)
}

function onPreviewKey(event: KeyboardEvent): void {
  if (window.prksShortcutLetter?.(event) !== 'p' || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
  const link = card.value?.querySelector<HTMLElement>('.work-card__link')
  if (link && preview(link)) event.preventDefault()
}
</script>

<template>
  <div
    ref="card"
    class="project-card project-card--work-card"
    :class="{ 'is-dragged': folderDrag.files?.ids.includes(workId) }"
    :data-work-id="workId"
    :data-prks-route="href || undefined"
    data-prks-middleclick-nav="1"
    :data-prks-found="options.found"
    @keydown="onKey"
    @contextmenu="onContextMenu"
    @pointerdown="onHold($event, openMenu)"
  >
    <a v-if="href" ref="link" class="work-card__link" :href="href" :data-prks-record-title="title" :aria-label="title" :aria-describedby="facts" :aria-keyshortcuts="thumbSrc ? 'P Shift+F10' : 'Shift+F10'">
      <div
        v-if="thumbSrc"
        :key="thumbSrc"
        class="work-card__thumb work-card__thumb--loading"
        :class="thumbKindClass"
        data-prks-thumb-state="loading"
        :data-prks-thumb-preview-kind="isVideoKind ? 'video' : 'pdf'"
        :data-prks-thumb-page="thumbPage || undefined"
      >
        <PrksDrawnCover v-bind="drawn" />
        <img loading="lazy" alt="" draggable="false" :src="WORK_THUMB_PLACEHOLDER" data-prks-thumb-lazy="1" />
      </div>
      <div
        v-else
        class="work-card__thumb work-card__thumb--empty"
        :class="thumbKindClass"
        data-prks-thumb-state="empty"
        :title="emptyTitle"
        aria-hidden="true"
      >
        <PrksDrawnCover v-bind="drawn" />
      </div>
      <span :id="`${id}-format`" class="work-card__format">{{ formatLabel }}</span>
      <div class="work-card__body">
        <div class="card-title" :title="title">{{ title }}</div>
        <div v-if="meta" :id="`${id}-meta`" class="meta-row work-card__meta">{{ meta }}</div>
        <div v-if="options.timestamp" class="work-card__context work-card__timestamp" :title="subtitle">
          <PrksIcon class="work-card__date-icon" :name="options.timestamp.icon" size="sm" />
          <span class="work-card__date" aria-hidden="true">{{ options.timestamp.text }}</span>
          <span :id="`${id}-context`" class="work-card__date-fallback">{{ subtitle }}</span>
        </div>
        <div v-else-if="subtitle || slots.context" :id="`${id}-context`" class="work-card__context"><slot name="context">{{ subtitle }}</slot></div>
        <div class="work-card__badges">
          <div class="work-card__badges-left">
            <PrksStatusBadge v-if="status" :id="`${id}-status`" :status="status" />
            <PrksDocType v-if="!options.hideDocTypeBadge" :id="`${id}-type`" :type="String(work.doc_type ?? '')" />
          </div>
          <div v-if="moreFiles" class="work-card__badges-right">
            <span v-if="moreFiles" :id="`${id}-files`" class="work-card__more-files" :title="t('components.workCard.moreFiles', { count: moreFiles })">
              <PrksIcon name="paperclip" size="sm" /><span aria-hidden="true">{{ formatters().number(moreFiles) }}</span><span class="prks-sr-only">{{ t('components.workCard.moreFiles', { count: moreFiles }) }}</span>
            </span>
          </div>
        </div>
      </div>
    </a>
    <PrksIconButton
      v-if="href && thumbSrc"
      class="work-card__preview-btn"
      tabindex="-1"
      size="sm"
      :label="t('components.workCard.openPreview', { title })"
      :title="t('components.workCard.openPreviewTooltip')"
      @click="preview($event.currentTarget as HTMLElement)"
    >
      <PrksIcon name="zoom-in" size="sm" />
    </PrksIconButton>
    <PrksIconButton
      v-if="href"
      ref="menuButton"
      class="work-card__menu-btn"
      tabindex="-1"
      size="sm"
      aria-haspopup="menu"
      :aria-expanded="menuShown"
      :label="t('workMenu.label', { title })"
      :title="t('workMenu.button')"
      @pointerdown.stop="closing = menuShown"
      @click="onMenuButton"
    >
      <PrksIcon name="ellipsis" size="sm" />
    </PrksIconButton>
  </div>
</template>

<style scoped>
.work-card__timestamp.work-card__context {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  color: var(--text-secondary);
  white-space: normal;
  overflow-wrap: anywhere;
}
.work-card__timestamp .work-card__date-icon {
  display: inline-flex;
  flex: none;
}
.work-card__timestamp:not(:has(svg)) .work-card__date-icon,
.work-card__timestamp:not(:has(svg)) .work-card__date,
.work-card__timestamp:has(svg) .work-card__date-fallback {
  display: none;
}
</style>
