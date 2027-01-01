<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, provide, ref, watch } from 'vue'
import OnMapsSection from '../pictures/OnMapsSection.vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { highlightsRecordKey } from '../highlights/session'
import ResearchTextEditor from '../research-text/ResearchTextEditor.vue'
import { useTextEdit } from '../research-text/text-edit'
import { conceptIntentsKey } from './intents'
import { researchMarkdownHtml } from './markdown'
import type { ConceptMentionOccurrence } from './types'
import type { ConceptDetailProjection } from './projection'
import { jumpToSection } from '../../components/sectionJump'

const MUTATION_ROLE = 'concept-mutation-control'

const props = defineProps<{
  projection: ConceptDetailProjection
}>()

const intents = inject(conceptIntentsKey)
const rootEl = ref<HTMLElement | null>(null)

const availability = computed(() => props.projection.availability)
const concept = computed(() => props.projection.concept)
const ready = computed(() => availability.value === 'ready' && !!concept.value)

provide(highlightsRecordKey, computed(() => (concept.value ? { type: 'concept' as const, id: concept.value.id } : null)))
const { state: definition, run: editDefinition, save: saveDefinition, cancel: cancelDefinition, inFocusedPane } = useTextEdit({
  flag: 'conceptEditing',
  generation: () => props.projection.generation,
  discardMessage: () => t('concepts.detail.discardDefinition', { name: concept.value?.name ?? '' }),
  opener: () => rootEl.value?.querySelector<HTMLElement>('#prks-concept-edit-def'),
})
function onEditDefinition(): void {
  const current = concept.value
  if (current && intents) void editDefinition((ask) => intents.editDefinition(current, ask))
}

const mentionCount = computed(() => Number(concept.value?.mention_count) || 0)
const definitionHtml = computed(() => researchMarkdownHtml(concept.value?.description))
function jumpTo(section: 'parents' | 'mentions'): void {
  jumpToSection(rootEl.value?.querySelector<HTMLElement>('#prks-concept-' + section + '-h'))
}

// Only the indexed span is known to be markup. The surrounding excerpt can
// include literal code with its opening fence or line breaks removed.
function mentionText({ snippet = '', start, end, snippet_start: offset }: ConceptMentionOccurrence): string {
  if (!snippet || start === undefined || end === undefined || offset === undefined ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(offset) ||
      start < 0 || end <= start || offset < 0) {
    return snippet
  }
  // snippet_start counts Python code points.
  const chars = Array.from(snippet)
  const limit = offset + (end - start)
  if (limit > chars.length) return snippet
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
    <PrksPageState v-if="availability === 'unavailable'" kind="unsaved" :reason="t('concepts.detail.unavailable')" />
    <PrksPageState
      v-else-if="availability === 'not-found' || !concept"
      kind="missing"
      :reason="t('concepts.detail.notFound')"
      record="concept"
      :list="{ label: t('routes.concepts.title'), href: '#/concepts' }"
    />
    <template v-else-if="ready && concept">
      <div class="prks-page-header page-header prks-record-header">
        <div class="page-header__title-row prks-record-header__title-row">
          <div>
            <p class="saved-view-detail__kicker">{{ t('common.kind.concept') }}</p>
            <h1 class="prks-page-title">{{ concept.name || t('common.kind.concept') }}</h1>
            <div v-if="concept.parents.length || mentionCount" class="prks-rel-summary concept-jumps">
              <PrksButton v-if="concept.parents.length" icon="network" size="sm" variant="ghost" @click="jumpTo('parents')">
                {{ t('concepts.detail.parentCount', { count: concept.parents.length }) }}
              </PrksButton>
              <PrksButton v-if="mentionCount" icon="file-text" size="sm" variant="ghost" @click="jumpTo('mentions')">
                {{ t('concepts.row.mentions', { count: mentionCount }) }}
              </PrksButton>
            </div>
          </div>
          <div v-if="!definition.open" class="page-header__actions">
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
            :action-id="definition.open ? undefined : 'prks-concept-edit-def'"
            :action-label="t('common.action.edit')"
            :action-role="MUTATION_ROLE"
            @action="onEditDefinition"
          />
          <ResearchTextEditor
            v-if="definition.open"
            v-model="definition.draft"
            :state="definition"
            :may-focus="inFocusedPane"
            :label="t('concepts.detail.definition')"
            heading-id="prks-concept-def-h"
            :help="t('concepts.dialog.markdown')"
            @save="saveDefinition"
            @cancel="cancelDefinition"
          />
          <div v-else class="research-md" v-html="definitionHtml"></div>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-concept-aliases-h">
          <PrksResearchSectionHead
            :title="t('concepts.detail.aliases')"
            heading-id="prks-concept-aliases-h"
            :action-id="definition.open ? undefined : 'prks-concept-edit-aliases'"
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
            :action-id="definition.open ? undefined : 'prks-concept-add-parent'"
            action-icon="plus"
            :action-label="t('concepts.detail.addParent')"
            :action-role="MUTATION_ROLE"
            :count="concept.parents.length || undefined"
            @action="concept && intents?.addParent(concept)"
          />
          <div v-if="concept.parents.length" class="list-view prks-research-index">
            <div v-for="row in concept.parents" :key="row.id" class="concept-parent">
              <PrksResearchRow :href="`#/concepts/${encodeURIComponent(row.id)}`" :title="row.name || row.id" />
              <PrksButton
                v-if="!definition.open"
                icon="x"
                variant="ghost"
                :compact-label="t('concepts.detail.removeParent', { name: row.name || row.id })"
                :data-prks-role="MUTATION_ROLE"
                @click="concept && intents?.removeParent(concept, row.id)"
              />
            </div>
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
              :key="mention.id"
              class="research-entity__mention"
            >
              <a
                class="research-entity__mention-title"
                :href="mention.href"
              >{{ mention.title }}</a>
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
        <OnMapsSection kind="concept" :id="concept.id" />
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
.concept-parent {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-xs);
}
.research-entity :deep(h2) { scroll-margin-top: 7rem; }
.research-entity :deep(h2:focus-visible) {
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
@media (max-width: 900px), (any-pointer: coarse) {
  .concept-jumps .prks-btn, .research-entity__mention-title, .prks-research-row { min-height: 44px; }
}
</style>
