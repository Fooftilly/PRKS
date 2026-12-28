<script setup lang="ts">
import { joinFacts } from '../i18n/bidi'
import { computed, ref, watch } from 'vue'
import { newDomId } from './dom-id'
import PrksIcon from './PrksIcon.vue'
import PrksIconButton from './PrksIconButton.vue'
import { t } from '../i18n'
import { openWorkPreview } from './work-preview'
import {
  WORK_THUMB_PLACEHOLDER,
  workCardCreditText,
  workCardEmptyThumbTitle,
  workCardFileSizeLabel,
  workCardHasPdf,
  workCardHref,
  workCardId,
  workCardIsVideoKind,
  workCardResolvedThumbPage,
  workCardStatus,
  workCardStatusClass,
  workCardThumbUrl,
  workCardTitle,
  workCardYearPlain,
  type PrksWorkCardOptions,
  type PrksWorkCardWork,
} from './work-card'

const props = defineProps<{
  work: PrksWorkCardWork
  options?: PrksWorkCardOptions
}>()

const options = computed(() => props.options || {})
const title = computed(() => workCardTitle(props.work))
const workId = computed(() => workCardId(props.work))
const href = computed(() => workCardHref(props.work))
const status = computed(() => workCardStatus(props.work))
const statusClass = computed(() => workCardStatusClass(status.value))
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
  meta.value && 'meta', status.value && 'status', typeBadgeHtml.value && 'type', subtitle.value && 'context',
].filter(Boolean).map((part) => `${id}-${part}`).join(' ') || undefined)
const fileSizeLabel = computed(() => workCardFileSizeLabel(props.work))
const isVideoKind = computed(() => workCardIsVideoKind(props.work))
const hasFile = computed(() => isVideoKind.value || workCardHasPdf(props.work))
const thumbKindClass = computed(() => (isVideoKind.value ? 'work-card__thumb--video' : 'work-card__thumb--pdf'))
const thumbSrc = computed(() => workCardThumbUrl(props.work, options.value))
const thumbPage = computed(() =>
  thumbSrc.value && !isVideoKind.value ? String(workCardResolvedThumbPage(props.work, options.value)) : '',
)
const emptyTitle = computed(() => workCardEmptyThumbTitle(props.work, options.value))
const statusIconHtml = computed(() => {
  if (!status.value) return ''
  const fn = window.prksProgressStatusIconHtml
  return typeof fn === 'function' ? fn(status.value, { className: 'status-badge__icon', size: 'sm' }) : ''
})
const typeBadgeHtml = computed(() => {
  if (options.value.hideDocTypeBadge) return ''
  const fn = window.prksDocTypeBadgeHtml
  return typeof fn === 'function' ? fn(String(props.work.doc_type ?? '')) : ''
})

watch(
  () => [workId.value, thumbSrc.value] as const,
  ([id, src]) => {
    if (!id || !src) return
    window.prksRegisterWorkThumbUrl?.(id, src)
  },
  { immediate: true },
)

const card = ref<HTMLElement | null>(null)

/** Opens the preview, unless Select mode is on or the thumbnail could not load. */
function preview(returnFocus: HTMLElement): boolean {
  if (!thumbSrc.value || window.prksWorkSelectionIsActive?.()) return false
  if (card.value?.querySelector('.work-card__thumb--error')) return false
  return openWorkPreview({
    title: title.value,
    href: href.value,
    src: thumbSrc.value,
    page: thumbPage.value,
    tabId: card.value?.closest<HTMLElement>('.prks-tile')?.dataset.prksTabId,
  }, returnFocus)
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
    :data-work-id="workId"
    :data-prks-route="href || undefined"
    data-prks-middleclick-nav="1"
    @keydown="onPreviewKey"
  >
    <a v-if="href" class="work-card__link" :href="href" :data-prks-record-title="title" :aria-label="title" :aria-describedby="facts" :aria-keyshortcuts="thumbSrc ? 'P' : undefined">
      <div
        v-if="thumbSrc"
        :key="thumbSrc"
        class="work-card__thumb work-card__thumb--loading"
        :class="thumbKindClass"
        :data-cover-title="title"
        data-prks-thumb-state="loading"
        :data-prks-thumb-preview-kind="isVideoKind ? 'video' : 'pdf'"
        :data-prks-thumb-page="thumbPage || undefined"
      >
        <img loading="lazy" alt="" :src="WORK_THUMB_PLACEHOLDER" data-prks-thumb-lazy="1" />
      </div>
      <div
        v-else
        class="work-card__thumb work-card__thumb--empty"
        :class="[thumbKindClass, { 'work-card__thumb--none': !hasFile }]"
        :data-cover-title="title"
        :data-cover-label="hasFile ? undefined : emptyTitle"
        data-prks-thumb-state="empty"
        :title="emptyTitle"
        aria-hidden="true"
      ></div>
      <div class="work-card__body">
        <div class="card-title" :title="title">{{ title }}</div>
        <div v-if="meta" :id="`${id}-meta`" class="meta-row work-card__meta">{{ meta }}</div>
        <div v-if="options.timestamp" class="work-card__context work-card__timestamp" :title="subtitle">
          <PrksIcon class="work-card__date-icon" :name="options.timestamp.icon" size="sm" />
          <span class="work-card__date" aria-hidden="true">{{ options.timestamp.text }}</span>
          <span :id="`${id}-context`" class="work-card__date-fallback">{{ subtitle }}</span>
        </div>
        <div v-else-if="subtitle" :id="`${id}-context`" class="work-card__context">{{ subtitle }}</div>
        <div class="work-card__badges">
          <div class="work-card__badges-left">
            <span v-if="status" :id="`${id}-status`" class="status-badge" :class="statusClass">
              <span v-if="statusIconHtml" style="display: contents" v-html="statusIconHtml"></span>{{ status }}
            </span>
            <span v-if="typeBadgeHtml" :id="`${id}-type`" style="display: contents" v-html="typeBadgeHtml"></span>
          </div>
          <div v-if="fileSizeLabel" class="work-card__badges-right">
            <span class="work-card__file-size">{{ fileSizeLabel }}</span>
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
