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
import { conceptIntentsKey } from './intents'
import { researchMarkdownHtml } from './markdown'
import type { ConceptDetailProjection } from './projection'

const MUTATION_ROLE = 'concept-mutation-control'

const props = defineProps<{
  projection: ConceptDetailProjection
}>()

const intents = inject(conceptIntentsKey)
const rootEl = ref<HTMLElement | null>(null)

const availability = computed(() => props.projection.availability)
const concept = computed(() => props.projection.concept)
const ready = computed(() => availability.value === 'ready' && !!concept.value)

const aliasSub = computed(() => {
  const n = concept.value?.aliases.length || 0
  return n ? t('concepts.detail.aliasCount', { count: n }) : ''
})

const parentSub = computed(() => {
  const n = concept.value?.parents.length || 0
  return n ? t('concepts.detail.parentCount', { count: n }) : ''
})

const mentionCount = computed(() => Number(concept.value?.mention_count) || 0)
const definitionHtml = computed(() => researchMarkdownHtml(concept.value?.description))
const summaryParts = computed(() => {
  const c = concept.value
  if (!c) return []
  const parentCount = c.parents.length
  return [
    parentCount ? t('concepts.detail.parentCount', { count: parentCount }) : null,
    mentionCount.value > 0 ? t('concepts.row.mentions', { count: mentionCount.value }) : null,
  ]
})

function refreshIcons(): void {
  const root = rootEl.value
  if (root && typeof window.prksRefreshIcons === 'function') window.prksRefreshIcons(root)
}

function onViewGraph(): void {
  if (concept.value) intents?.viewGraph(concept.value)
}
function onRename(): void {
  if (concept.value) void intents?.rename(concept.value)
}
function onDelete(): void {
  if (concept.value) void intents?.remove(concept.value)
}

watch(
  () =>
    [
      props.projection.generation,
      concept.value?.id,
      concept.value?.name,
      concept.value?.description,
      concept.value?.aliases,
      concept.value?.parents,
      concept.value?.children,
      concept.value?.mention_count,
    ] as const,
  () => {
    refreshIcons()
  },
  { flush: 'post' },
)
</script>

<template>
  <div ref="rootEl" data-prks-concept-detail-view>
    <template v-if="availability === 'unavailable'">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('concepts.detail.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.itemUnavailable') }}
      </PrksInlineMessage>
    </template>
    <template v-else-if="availability === 'not-found' || !concept">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('concepts.detail.notFound') }}</h2>
      </div>
      <p class="meta-row">
        <PrksLinkButton href="#/concepts">{{ t('concepts.detail.back') }}</PrksLinkButton>
      </p>
    </template>
    <template v-else-if="ready && concept">
      <div class="prks-page-header page-header">
        <div class="page-header__title-row">
          <div>
            <p class="saved-view-detail__kicker">{{ t('common.kind.concept') }}</p>
            <h2 class="prks-page-title">{{ concept.name || t('common.kind.concept') }}</h2>
            <PrksRelSummary :parts="summaryParts" />
          </div>
          <div class="page-header__actions">
            <PrksButton icon="share-2" :compact-label="t('common.action.viewGraph')" id="prks-concept-view-graph" @click="onViewGraph" />
            <PrksButton
              icon="pencil"
              id="prks-concept-rename"
              :data-prks-role="MUTATION_ROLE"
              @click="onRename"
            >
              {{ t('common.action.rename') }}
            </PrksButton>
            <PrksButton
              icon="trash"
              :compact-label="t('common.action.delete')"
              id="prks-concept-delete"
              variant="quiet-danger"
              class="prks-page-action--destructive"
              :data-prks-role="MUTATION_ROLE"
              @click="onDelete"
            />
          </div>
        </div>
      </div>
      <div class="research-entity">
        <section class="research-entity__section" aria-labelledby="prks-concept-def-h">
          <PrksResearchSectionHead
            :title="t('concepts.detail.definition')"
            heading-id="prks-concept-def-h"
            action-id="prks-concept-edit-def"
            :action-label="t('common.action.edit')"
            :action-role="MUTATION_ROLE"
            @action="concept && intents?.editDefinition(concept)"
          />
          <div class="research-md" v-html="definitionHtml"></div>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-concept-aliases-h">
          <PrksResearchSectionHead
            :title="t('concepts.detail.aliases')"
            heading-id="prks-concept-aliases-h"
            action-id="prks-concept-edit-aliases"
            :action-label="t('common.action.edit')"
            :action-role="MUTATION_ROLE"
            :sub="aliasSub || undefined"
            @action="concept && intents?.editAliases(concept)"
          />
          <div v-if="concept.aliases.length" class="research-entity__chips">
            <span
              v-for="alias in concept.aliases"
              :key="alias"
              class="tag research-entity__alias-chip"
            >{{ alias }}</span>
          </div>
          <p v-else class="meta-row">{{ t('concepts.detail.noAliases') }}</p>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-concept-parents-h">
          <PrksResearchSectionHead
            :title="t('concepts.detail.parents')"
            heading-id="prks-concept-parents-h"
            action-id="prks-concept-edit-parents"
            :action-label="t('common.action.edit')"
            :action-role="MUTATION_ROLE"
            :sub="parentSub || undefined"
            @action="concept && intents?.editParents(concept)"
          />
          <div v-if="concept.parents.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in concept.parents"
              :key="row.id"
              :href="`#/concepts/${encodeURIComponent(row.id)}`"
              :title="row.name || row.id"
              :kind="t('common.kind.concept')"
            />
          </div>
          <p v-else class="meta-row">{{ t('concepts.detail.topLevel') }}</p>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-concept-children-h">
          <PrksResearchSectionHead :title="t('concepts.detail.subconcepts')" heading-id="prks-concept-children-h" />
          <div v-if="concept.children.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in concept.children"
              :key="row.id"
              :href="`#/concepts/${encodeURIComponent(row.id)}`"
              :title="row.name || row.id"
              :kind="t('common.kind.concept')"
            />
          </div>
          <p v-else class="meta-row">{{ t('concepts.detail.noSubconcepts') }}</p>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-concept-mentions-h">
          <PrksResearchSectionHead
            :title="t('concepts.detail.mentions')"
            heading-id="prks-concept-mentions-h"
            :count="mentionCount"
          />
          <div v-if="concept.mentions.length" class="research-entity__mentions">
            <div
              v-for="mention in concept.mentions"
              :key="mention.work_id"
              class="research-entity__mention"
            >
              <a
                class="research-entity__mention-title"
                :href="`#/works/${encodeURIComponent(mention.work_id)}`"
              >{{ mention.title || mention.work_id }}</a>
              <p
                v-for="(occ, idx) in mention.occurrences || []"
                :key="idx"
                class="research-entity__mention-snippet meta-row"
              >…{{ occ.snippet || '' }}…</p>
            </div>
          </div>
          <p v-else class="meta-row">{{ t('concepts.detail.noMentions') }}</p>
        </section>
        <ProjectReferencesSection target-type="concept" :target-id="concept.id" />
      </div>
    </template>
  </div>
</template>
