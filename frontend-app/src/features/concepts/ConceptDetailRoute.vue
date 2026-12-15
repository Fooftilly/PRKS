<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref, watch } from 'vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksLinkButton from '../../components/PrksLinkButton.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { conceptIntentsKey } from './intents'
import { researchMarkdownHtml } from './markdown'
import type { ConceptMentionOccurrence } from './types'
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

const mentionCount = computed(() => Number(concept.value?.mention_count) || 0)
const definitionHtml = computed(() => researchMarkdownHtml(concept.value?.description))
function jumpTo(section: 'parents' | 'mentions'): void {
  const heading = rootEl.value?.querySelector<HTMLElement>('#prks-concept-' + section + '-h')
  if (!heading) return
  heading.tabIndex = -1
  heading.focus({ preventScroll: true })
  heading.scrollIntoView?.({ block: 'start' })
}

// Only the indexed span is known to be markup. The surrounding excerpt can
// include literal code with its opening fence or line breaks removed.
function mentionText({ snippet = '', start, end }: ConceptMentionOccurrence): string {
  if (!snippet || start === undefined || end === undefined ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    return snippet
  }
  // note_snippet in backend/domain/research/rules.py uses Python code points
  // and prepends an ellipsis when the leading context is truncated.
  const radius = 80
  const offset = start > radius ? radius + 1 : start
  const chars = Array.from(snippet)
  const limit = offset + (end - start)
  if (limit > chars.length || (start > radius && chars[0] !== '…')) return snippet
  const marker = chars.slice(offset, limit).join('')
  const [ref] = window.prksParseResearchMarkup(marker).conceptRefs
  if (!ref || ref.start !== 0 || ref.end !== marker.length) return snippet
  return chars.slice(0, offset).join('') + ref.name + chars.slice(limit).join('')
}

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
            <div v-if="concept.parents.length || mentionCount" class="prks-rel-summary concept-jumps">
              <PrksButton v-if="concept.parents.length" icon="network" size="sm" variant="ghost" @click="jumpTo('parents')">
                {{ t('concepts.detail.parentCount', { count: concept.parents.length }) }}
              </PrksButton>
              <PrksButton v-if="mentionCount" icon="file-text" size="sm" variant="ghost" @click="jumpTo('mentions')">
                {{ t('concepts.row.mentions', { count: mentionCount }) }}
              </PrksButton>
            </div>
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
            :count="concept.aliases.length || undefined"
            @action="concept && intents?.editAliases(concept)"
          />
          <div
            v-if="concept.aliases.length"
            class="research-entity__chips"
            role="list"
            :aria-label="t('concepts.detail.aliasCount', { count: concept.aliases.length })"
          >
            <span
              v-for="alias in concept.aliases"
              :key="alias"
              role="listitem"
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
            :count="concept.parents.length || undefined"
            @action="concept && intents?.editParents(concept)"
          />
          <div v-if="concept.parents.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in concept.parents"
              :key="row.id"
              :href="`#/concepts/${encodeURIComponent(row.id)}`"
              :title="row.name || row.id"
            />
          </div>
          <p v-else class="meta-row">{{ t('concepts.detail.topLevel') }}</p>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-concept-children-h">
          <PrksResearchSectionHead :title="t('concepts.detail.subconcepts')" heading-id="prks-concept-children-h" :count="concept.children.length || undefined" />
          <div v-if="concept.children.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in concept.children"
              :key="row.id"
              :href="`#/concepts/${encodeURIComponent(row.id)}`"
              :title="row.name || row.id"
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
              >{{ mentionText(occ) }}</p>
            </div>
          </div>
          <p v-else class="meta-row">{{ t('concepts.detail.noMentions') }}</p>
        </section>
        <ProjectReferencesSection target-type="concept" :target-id="concept.id" />
      </div>
    </template>
  </div>
</template>

<style scoped>
[data-prks-concept-detail-view] {
  max-width: 46rem;
  container: concept / inline-size;
}
.page-header__title-row > :first-child { min-width: 0; }
.prks-page-title, .research-entity__mention, .research-entity__alias-chip { overflow-wrap: anywhere; }
.concept-jumps {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.concept-jumps .prks-btn {
  white-space: normal;
  color: var(--accent-text, var(--text-primary));
  padding-inline: var(--space-xs);
}
.research-entity :deep(h3) { scroll-margin-top: 7rem; }
.research-entity :deep(h3:focus-visible) {
  outline: 2px solid var(--focus-ring);
  outline-offset: -1px;
}
.research-md { margin-block: var(--space-xs) 0; }
.research-md :deep(p:last-child) { margin-bottom: 0; }
.research-entity__chips { margin-top: var(--space-xs); }
.research-entity__mention {
  padding-top: var(--space-sm);
  border-top: 1px solid var(--border);
}
.research-entity__mention-title {
  display: flex;
  align-items: center;
  min-height: 36px;
}
.research-entity__mention-snippet {
  padding-left: 0;
  line-height: var(--line-reading);
}
@container concept (max-width: 32rem) {
  .page-header__actions { width: 100%; }
  .prks-page-action--destructive { margin-inline-start: auto; }
}
@media (max-width: 900px), (pointer: coarse) {
  .concept-jumps .prks-btn, .research-entity__mention-title, .prks-research-row { min-height: 44px; }
}
</style>
