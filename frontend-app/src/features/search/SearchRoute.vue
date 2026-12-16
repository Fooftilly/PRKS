<script setup lang="ts">
import { computed, onMounted, ref, watch, type Ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { t } from '../../i18n'
import SearchResultsCollection from './SearchResultsCollection.vue'
import type { SearchIntents } from './intents'
import { searchTitle, type SearchRouteProjection } from './projection'

const props = defineProps<{
  projection: SearchRouteProjection
  intents: SearchIntents
  refreshing: Readonly<Ref<boolean>>
}>()

const rootEl = ref<HTMLElement | null>(null)
const modeHost = ref<HTMLElement | null>(null)

const request = computed(() => props.projection.request)
const busy = computed(() => props.refreshing.value)
const title = computed(() => searchTitle(request.value))
const showForm = computed(() => !request.value.tag)
const modes = [
  { any: true, label: 'savedViews.form.allFields', icon: 'layers' },
  { any: false, label: 'savedViews.form.modeAdvanced', icon: 'sliders-horizontal' },
] as const
const scopeTotal = computed(() => props.projection.results.rows.length)
const scopeLabel = computed(() => t('search.result', { count: scopeTotal.value }))

// Switching the draft mode must not change the displayed results or the saved view.
const any = ref(false)
const q = ref('')
const author = ref('')
const publisher = ref('')

const criteria = computed(() => {
  const applied = request.value
  if (applied.tag) return []
  const all: { field: 'q' | 'author' | 'publisher', icon: string, label: string }[] = [
    applied.any
      ? { field: 'q', icon: 'layers', label: t('search.allLabel') }
      : { field: 'q', icon: 'fileText', label: t('search.keywordsLabel') },
    { field: 'author', icon: 'user', label: t('search.author') },
    { field: 'publisher', icon: 'building-2', label: t('search.publisher') },
  ]
  return all.filter(({ field }) => applied[field])
})
// Chips replace the heading only when they carry more than the query it already names.
const filtered = computed(() => criteria.value.some(({ field }) => field !== 'q'))
const changed = computed(() => any.value !== request.value.any || q.value !== request.value.q ||
  author.value !== request.value.author || publisher.value !== request.value.publisher)

function removeCriterion(field?: 'q' | 'author' | 'publisher'): void {
  if (busy.value || changed.value) return
  if (field) props.intents.removeCriterion(request.value, field)
  else props.intents.clear()
}

function resetDraft(): void {
  any.value = request.value.any
  q.value = request.value.q
  author.value = request.value.author
  publisher.value = request.value.publisher
}

// A results refresh can present a fresh request object for the same submitted search.
watch(
  [
    () => request.value.any,
    () => request.value.q,
    () => request.value.author,
    () => request.value.publisher,
    () => request.value.tag,
  ],
  resetDraft,
  { immediate: true },
)

function run(): void {
  if (busy.value) return
  props.intents.run({
    any: any.value,
    q: q.value,
    author: author.value,
    publisher: publisher.value,
  })
}

function paintMode(): void {
  const host = modeHost.value
  if (!host) return
  host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-search') ?? ''
  window.prksBindWorkBrowseMode?.(rootEl.value)
  window.prksRefreshIcons?.(rootEl.value)
}

onMounted(paintMode)
watch(() => props.projection.generation, paintMode, { flush: 'post' })
</script>

<template>
  <div ref="rootEl" data-prks-search-view>
    <div class="prks-page-header page-header page-header--search">
      <h2 class="prks-page-title" :class="{ 'prks-sr-only': filtered }">{{ title }}</h2>
      <div v-if="criteria.length" class="search-criteria" role="group" :aria-label="t('search.applied')">
        <PrksButton
          v-for="criterion in criteria"
          :key="criterion.field"
          :data-search-remove="criterion.field"
          :icon="criterion.icon"
          size="sm"
          :disabled="busy || changed"
          :aria-label="t('search.removeFilter', { field: criterion.label, value: request[criterion.field] })"
          :title="t('search.appliedFilter', { field: criterion.label, value: request[criterion.field] })"
          @click="removeCriterion(criterion.field)"
        >
          <span class="search-criteria__value">{{ request[criterion.field] }}</span>
          <PrksIcon v-if="!changed" name="x" />
        </PrksButton>
        <PrksButton v-if="changed" size="sm" variant="ghost" :disabled="busy" @click="resetDraft">
          {{ t('search.resetDraft') }}
        </PrksButton>
        <PrksButton v-else size="sm" variant="ghost" :disabled="busy" data-search-clear @click="removeCriterion()">
          {{ t('search.clearAll') }}
        </PrksButton>
      </div>
      <div class="page-header__title-row">
        <PrksScopeLine
            :total="scopeTotal"
            :label="scopeLabel"
            :text="busy ? t('common.status.loading') : undefined"
          />
        <div class="page-header__actions">
          <div ref="modeHost" class="work-html-slot" data-prks-search-mode-host></div>
          <PrksButton
            v-if="projection.canOfferSave"
            id="prks-save-view-btn"
            icon="bookmark"
            :busy="busy"
            :compact-label="t('search.saveView')"
            @click="intents.saveView()"
          />
          <fieldset data-prks-work-selection-host :disabled="busy"></fieldset>
        </div>
      </div>
      <div v-if="showForm" class="search-advanced" :class="{ 'search-advanced--all': any }" role="search">
        <div
          class="prks-segmented prks-segmented--normal search-advanced__mode"
          role="group"
          :aria-label="t('savedViews.form.mode')"
        >
          <button
            v-for="mode in modes"
            :key="mode.label"
            type="button"
            class="prks-segmented__btn"
            :aria-pressed="any === mode.any"
            @click="any = mode.any"
          >
            <PrksIcon :name="mode.icon" size="nav" />
            {{ t(mode.label) }}
          </button>
        </div>
        <label class="tag-add-shell search-advanced__query">
          <span class="tag-add-shell__field">
            <PrksIcon class="tag-add-shell__icon" :name="any ? 'layers' : 'fileText'" />
            <input
              :id="any ? 'search-any-input' : 'search-q-input'"
              v-model="q"
              type="search"
              class="tag-add-shell__input"
              :placeholder="any ? t('search.allPlaceholder') : t('search.keywordsPlaceholder')"
              maxlength="500"
              autocomplete="off"
              :aria-label="any ? t('search.allLabel') : t('search.keywordsLabel')"
              @keydown.enter="run"
            />
          </span>
        </label>
        <template v-if="!any">
          <label class="tag-add-shell search-advanced__author">
            <span class="tag-add-shell__field">
              <PrksIcon class="tag-add-shell__icon" name="user" />
              <input
                id="search-author-input"
                v-model="author"
                type="search"
                class="tag-add-shell__input"
                :placeholder="t('search.author')"
                :title="t('search.authorPlaceholder')"
                maxlength="200"
                autocomplete="off"
                :aria-label="t('search.authorLabel')"
                @keydown.enter="run"
              />
            </span>
          </label>
          <label class="tag-add-shell search-advanced__publisher">
            <span class="tag-add-shell__field">
              <PrksIcon class="tag-add-shell__icon" name="building-2" />
              <input
                id="search-publisher-input"
                v-model="publisher"
                type="search"
                class="tag-add-shell__input"
                :placeholder="t('search.publisher')"
                :title="t('search.publisherPlaceholder')"
                maxlength="200"
                autocomplete="off"
                :aria-label="t('search.publisherLabel')"
                @keydown.enter="run"
              />
            </span>
          </label>
        </template>
        <PrksButton
          id="search-run-btn"
          class="search-advanced__submit"
          icon="search"
          :busy="busy"
          variant="primary"
          :compact-label="t('search.search')"
          @click="run"
        />
      </div>
    </div>
    <SearchResultsCollection :projection="projection.results" />
  </div>
</template>

<style scoped>
.search-criteria {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
  min-width: 0;
}
.search-criteria .prks-btn { max-width: 100%; min-width: 0; }
.search-criteria__value {
  min-width: 0;
  max-width: 20ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .search-criteria .prks-btn { min-height: 44px; }
}
</style>
