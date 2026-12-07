<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref, watch } from 'vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksLinkButton from '../../components/PrksLinkButton.vue'
import PrksRelSummary from '../../components/PrksRelSummary.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { positionIntentsKey } from './intents'
import { researchMarkdownHtml } from './markdown'
import { emptyParagraphHtml } from '../../research-index/markdown'
import type { PositionDetailProjection } from './projection'

const props = defineProps<{
  projection: PositionDetailProjection
}>()

const intents = inject(positionIntentsKey)
const rootEl = ref<HTMLElement | null>(null)

const availability = computed(() => props.projection.availability)
const position = computed(() => props.projection.position)
const ready = computed(() => availability.value === 'ready' && !!position.value)
const argumentList = computed(() => position.value?.arguments ?? [])
const descriptionHtml = computed(() => {
  const text = String(position.value?.description || '')
  if (!text.trim()) return emptyParagraphHtml(t('positions.detail.noDescription'))
  return researchMarkdownHtml(text)
})
const summaryParts = computed(() => {
  const n = argumentList.value.length
  return [
    n ? t('positions.detail.targeting', { count: n }) : null,
  ]
})

function refreshIcons(): void {
  const root = rootEl.value
  if (root && typeof window.prksRefreshIcons === 'function') window.prksRefreshIcons(root)
}

function onViewGraph(): void {
  if (position.value) intents?.viewGraph(position.value)
}

watch(
  () =>
    [
      props.projection.generation,
      position.value?.id,
      position.value?.name,
      position.value?.description,
      position.value?.arguments,
    ] as const,
  () => {
    refreshIcons()
  },
  { flush: 'post' },
)
</script>

<template>
  <div ref="rootEl" data-prks-position-detail-view>
    <template v-if="availability === 'unavailable'">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('positions.detail.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.itemUnavailable') }}
      </PrksInlineMessage>
    </template>
    <template v-else-if="availability === 'not-found' || !position">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('positions.detail.notFound') }}</h2>
      </div>
      <p class="meta-row">
        <PrksLinkButton href="#/positions">{{ t('positions.detail.back') }}</PrksLinkButton>
      </p>
    </template>
    <template v-else-if="ready && position">
      <div class="prks-page-header page-header">
        <div class="page-header__title-row">
          <div>
            <p class="saved-view-detail__kicker">{{ t('common.kind.position') }}</p>
            <h2 class="prks-page-title">{{ position.name || t('common.kind.position') }}</h2>
            <PrksRelSummary :parts="summaryParts" />
          </div>
          <div class="page-header__actions">
            <PrksButton id="prks-position-view-graph" @click="onViewGraph">
              {{ t('common.action.viewGraph') }}
            </PrksButton>
          </div>
        </div>
      </div>
      <div class="research-entity">
        <section class="research-entity__section" aria-labelledby="prks-position-desc-h">
          <PrksResearchSectionHead :title="t('positions.detail.description')" heading-id="prks-position-desc-h" />
          <div class="research-md" v-html="descriptionHtml"></div>
        </section>
        <section class="research-entity__section" aria-labelledby="prks-position-args-h">
          <PrksResearchSectionHead
            :title="t('positions.detail.arguments')"
            heading-id="prks-position-args-h"
            :count="argumentList.length"
          />
          <div v-if="argumentList.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in argumentList"
              :key="row.id"
              :href="`#/arguments/${encodeURIComponent(row.id)}`"
              :title="row.name || row.id"
              :kind="row.kind === 'stance' ? t('arguments.kind.stance') : t('arguments.kind.argument')"
              :meta="[row.verdict_label || row.verdict_id || ''].filter(Boolean)"
              data-prks-role="position-argument-link"
            />
          </div>
          <p v-else class="meta-row">{{ t('positions.detail.noArguments') }}</p>
        </section>
        <ProjectReferencesSection target-type="position" :target-id="position.id" />
      </div>
    </template>
  </div>
</template>
