<script setup lang="ts">
import { formatters, t } from '../../i18n'
import { computed, inject, nextTick, provide, ref, watch } from 'vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { highlightsRecordKey } from '../highlights/session'
import ResearchTextEditor from '../research-text/ResearchTextEditor.vue'
import { useTextEdit } from '../research-text/text-edit'
import { positionIntentsKey } from './intents'
import { researchMarkdownHtml } from './markdown'
import { emptyParagraphHtml } from '../../research-index/markdown'
import type { PositionDetailProjection } from './projection'
import { focusSection, jumpToSection } from '../../components/sectionJump'

const MUTATION_ROLE = 'position-mutation-control'

const props = defineProps<{
  projection: PositionDetailProjection
}>()

const intents = inject(positionIntentsKey)
const rootEl = ref<HTMLElement | null>(null)

const availability = computed(() => props.projection.availability)
const position = computed(() => props.projection.position)
const ready = computed(() => availability.value === 'ready' && !!position.value)
provide(highlightsRecordKey, computed(() => (position.value ? { type: 'position' as const, id: position.value.id } : null)))
const { state: description, run: editDescription, save: saveDescription, cancel: cancelDescription, inFocusedPane } = useTextEdit({
  flag: 'positionEditing',
  generation: () => props.projection.generation,
  discardMessage: () => t('positions.detail.discardDescription', { name: position.value?.name ?? '' }),
  opener: () => rootEl.value?.querySelector<HTMLElement>('#prks-position-edit-desc'),
})
function onEditDescription(): void {
  const current = position.value
  if (current && intents) void editDescription((ask) => intents.editDescription(current, ask))
}
const argumentList = computed(() => position.value?.arguments ?? [])
const descriptionHtml = computed(() => {
  const text = String(position.value?.description || '')
  if (!text.trim()) return emptyParagraphHtml(t('positions.detail.noDescription'))
  return researchMarkdownHtml(text)
})
const selectedVerdict = ref<string | null>(null)
// Derive the options from the full, already resolved list, including older verdicts.
const verdicts = computed(() => {
  const counts = new Map<string, { label: string; count: number }>()
  for (const row of argumentList.value) {
    const id = row.verdict_id
    if (!id) continue
    const option = counts.get(id)
    if (option) option.count++
    else counts.set(id, { label: row.verdict_label || id, count: 1 })
  }
  return counts
})
const visibleArguments = computed(() => selectedVerdict.value === null
  ? argumentList.value
  : argumentList.value.filter(row => row.verdict_id === selectedVerdict.value))

const verdictGroup = ref<HTMLElement | null>(null)

watch([() => position.value?.id, verdicts], ([id, options], [oldId]) => {
  if (id !== oldId || options.size < 2 || (selectedVerdict.value !== null && !options.has(selectedVerdict.value))) {
    selectedVerdict.value = null
  }
  const focused = document.activeElement
  const held = id === oldId && focused instanceof HTMLElement && verdictGroup.value?.contains(focused)
    ? focused.dataset.verdict
    : undefined
  if (held === undefined || (options.size > 1 && (held === '' || options.has(held)))) return
  // Removing the focused verdict button drops focus to the page.
  void nextTick(() => {
    const all = verdictGroup.value?.querySelector<HTMLElement>('[data-verdict=""]')
    if (all) all.focus()
    else focusSection(argumentsHeading())
  })
})

function argumentsHeading(): HTMLElement | null | undefined {
  return rootEl.value?.querySelector<HTMLElement>('#prks-position-args-h')
}

function jumpToArguments(): void {
  jumpToSection(argumentsHeading())
}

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
    <PrksPageState v-if="availability === 'unavailable'" kind="unsaved" :reason="t('positions.detail.unavailable')" />
    <PrksPageState
      v-else-if="availability === 'not-found' || !position"
      kind="missing"
      :reason="t('positions.detail.notFound')"
      record="position"
      :list="{ label: t('routes.positions.title'), href: '#/positions' }"
    />
    <template v-else-if="ready && position">
      <div class="prks-page-header page-header prks-record-header">
        <div class="page-header__title-row prks-record-header__title-row">
          <div>
            <p class="saved-view-detail__kicker">{{ t('common.kind.position') }}</p>
            <h1 class="prks-page-title">{{ position.name || t('common.kind.position') }}</h1>
            <PrksButton
              v-if="argumentList.length"
              class="position-jump"
              icon="messages-square"
              variant="ghost"
              size="sm"
              @click="jumpToArguments"
            >
              {{ t('positions.detail.targeting', { count: argumentList.length }) }}
            </PrksButton>
          </div>
          <div v-if="!description.open" class="page-header__actions">
            <PrksButton icon="share-2" :compact-label="t('common.action.viewGraph')" id="prks-position-view-graph" @click="onViewGraph" />
            <PrksButton icon="pencil" id="prks-position-rename" :data-prks-role="MUTATION_ROLE" @click="intents?.rename(position)">
              {{ t('common.action.rename') }}
            </PrksButton>
            <PrksButton
              icon="trash"
              :compact-label="t('common.action.delete')"
              id="prks-position-delete"
              variant="quiet-danger"
              class="prks-page-action--destructive"
              :data-prks-role="MUTATION_ROLE"
              @click="intents?.remove(position)"
            />
          </div>
        </div>
      </div>
      <div class="research-entity">
        <section class="research-entity__section" aria-labelledby="prks-position-desc-h">
          <PrksResearchSectionHead
            :title="t('positions.detail.description')"
            heading-id="prks-position-desc-h"
            :action-id="description.open ? undefined : 'prks-position-edit-desc'"
            :action-label="t('common.action.edit')"
            :action-role="MUTATION_ROLE"
            @action="onEditDescription"
          />
          <ResearchTextEditor
            v-if="description.open"
            v-model="description.draft"
            :state="description"
            :may-focus="inFocusedPane"
            :label="t('positions.detail.description')"
            heading-id="prks-position-desc-h"
            :help="t('positions.dialog.markdown')"
            @save="saveDescription"
            @cancel="cancelDescription"
          />
          <div v-else class="research-md" v-html="descriptionHtml"></div>
        </section>
        <section class="research-entity__section position-arguments" aria-labelledby="prks-position-args-h">
          <PrksResearchSectionHead
            :title="t('positions.detail.arguments')"
            heading-id="prks-position-args-h"
            :count="argumentList.length"
          >
            <template v-if="!description.open" #actions>
              <PrksButton
                icon="plus"
                size="sm"
                id="prks-position-new-argument"
                :data-prks-role="MUTATION_ROLE"
                @click="intents?.createArgument(position, 'argument')"
              >
                {{ t('positions.detail.newArgument') }}
              </PrksButton>
              <PrksButton
                icon="plus"
                size="sm"
                id="prks-position-new-stance"
                :data-prks-role="MUTATION_ROLE"
                @click="intents?.createArgument(position, 'stance')"
              >
                {{ t('positions.detail.newStance') }}
              </PrksButton>
            </template>
          </PrksResearchSectionHead>
          <div
            v-if="verdicts.size > 1"
            ref="verdictGroup"
            role="group"
            :aria-label="t('arguments.form.verdict')"
            class="position-verdicts prks-segmented prks-segmented--normal"
          >
            <button
              type="button"
              class="prks-segmented__btn"
              :class="{ 'prks-segmented__btn--active': selectedVerdict === null }"
              :aria-pressed="selectedVerdict === null"
              data-verdict=""
              @click="selectedVerdict = null"
            >
              {{ t('common.filterAll') }} <span>{{ formatters().number(argumentList.length) }}</span>
            </button>
            <button
              v-for="[id, option] in verdicts"
              :key="id"
              type="button"
              class="prks-segmented__btn"
              :class="{ 'prks-segmented__btn--active': selectedVerdict === id }"
              :aria-pressed="selectedVerdict === id"
              :data-verdict="id"
              @click="selectedVerdict = id"
            >
              {{ option.label }} <span>{{ formatters().number(option.count) }}</span>
            </button>
          </div>
          <div v-if="argumentList.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in visibleArguments"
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

<style scoped>
.position-jump.prks-btn {
  padding-inline: var(--space-xs);
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: start;
}
.research-entity :deep(h2) { scroll-margin-top: 7rem; }
.position-arguments { container-type: inline-size; }
/* A grid, not flex-basis: percentage bases ignore the gap and wrap 3 + 1. */
.position-verdicts.prks-segmented {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 7rem), 1fr));
  margin-block: var(--space-sm);
}
.position-verdicts .prks-segmented__btn {
  min-width: 0;
  min-height: var(--control-height-md);
  flex-wrap: wrap;
  gap: var(--space-xs);
  padding: var(--space-xs);
  overflow-wrap: anywhere;
}
.position-verdicts span { font-variant-numeric: tabular-nums; }
/* Keep four choices balanced in phone and split-pane layouts. */
.position-verdicts.prks-segmented:has(> :nth-child(4):last-child) { grid-template-columns: repeat(4, minmax(0, 1fr)); }
@container (max-width: 30rem) {
  .position-verdicts.prks-segmented:has(> :nth-child(4):last-child) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (any-pointer: coarse), (max-width: 48rem) {
  .position-verdicts .prks-segmented__btn, .position-jump.prks-btn, .prks-research-row { min-height: 44px; }
}
</style>
