<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch, type Ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksKindSelects from '../../components/PrksKindSelects.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksWorkSort from '../../components/PrksWorkSort.vue'
import { formatters, NO_TEXT, t, type LiveText } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import SearchHighlights from './SearchHighlights.vue'
import SearchNotes from './SearchNotes.vue'
import SearchBangList from './SearchBangList.vue'
import SearchResultsCollection from './SearchResultsCollection.vue'
import { newDomId } from '../../components/dom-id'
import type { SearchIntents, SearchTab } from './intents'
import type { SearchCriterion } from './types'
import { bangHints, bangOf, chosenKind, clauseText, parseBangs, textToFindIn, withKind, withoutPart } from './bangs'
import { definitionFromRoute, summaryText } from './codec'
import { useBangList } from './use-bang-list'
import { useSourceView } from './use-source-view'
import { sameSearch, searchResultCount, searchTitle, type SearchRouteProjection } from './projection'

const props = defineProps<{
  projection: SearchRouteProjection
  intents: SearchIntents
  refreshing: Readonly<Ref<boolean>>
}>()

const rootEl = ref<HTMLElement | null>(null)
const modeHost = ref<HTMLElement | null>(null)

const request = computed(() => props.projection.request)
const failed = computed(() => !!props.projection.results.failure)
const { actionBusy, withBusy } = usePendingAction()
const busy = computed(() => props.refreshing.value)
const submitted = computed(() => props.projection.canOfferSave)
const title = computed(() => submitted.value ? searchTitle(request.value) : t('search.search'))
const showForm = computed(() => !request.value.tag)
const modes = [
  { any: true, label: 'savedViews.form.allFields', icon: 'layers' },
  { any: false, label: 'savedViews.form.modeAdvanced', icon: 'sliders-horizontal' },
] as const
const fileTotal = computed(() => props.projection.results.rows.length)
const scopeTotal = computed(() => searchResultCount(props.projection.results))
const scopeLabel = computed(() => t('search.result', { count: scopeTotal.value }))

/* Highlights and notes need words. The filters beside the words are for files only, but bangs limit all three.
   Each has an answer of its own; words that the search refuses are refused for all. */
const refused = computed(() => props.projection.results.failure?.canRetry === false)
const onlyFiles = computed(() => !submitted.value || refused.value || !!request.value.tag || !!request.value.author || !!request.value.publisher || !!request.value.copy_kind)
const asked = computed(() => {
  const q = onlyFiles.value ? '' : request.value.q
  const kinds = new Set(parseBangs(q).clauses.map(({ kind }) => kind).filter((kind) => kind === 'highlights' || kind === 'notes'))
  return { highlights: !!textToFindIn(q, 'highlights'), notes: !!textToFindIn(q, 'notes'), first: kinds.size === 1 ? [...kinds][0] as SearchTab : 'files' }
})
const hasTabs = computed(() => asked.value.highlights || asked.value.notes)
const chosen = ref<SearchTab>('files')
watch(() => props.projection.canonicalHash, () => { chosen.value = props.intents.tab ?? asked.value.first }, { immediate: true })
const tab = computed(() => (chosen.value !== 'files' && asked.value[chosen.value] ? chosen.value : 'files'))
const highlightCount = ref<number | null>(null)
const noteCount = ref<number | null>(null)
const domId = newDomId()
const tabs = computed(() => [
  { id: 'files' as const, label: t('search.tabs.files'), count: busy.value || failed.value ? null : scopeTotal.value },
  ...(asked.value.highlights ? [{ id: 'highlights' as const, label: t('search.tabs.highlights'), count: highlightCount.value }] : []),
  ...(asked.value.notes ? [{ id: 'notes' as const, label: t('search.tabs.notes'), count: noteCount.value }] : []),
])

function onTabKey(event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const all = tabs.value.map(({ id }) => id)
  const at = all.indexOf(tab.value)
  const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: -1 }[event.key]
  if (to === undefined) return
  event.preventDefault()
  const next = all.at(to % all.length)!
  chosen.value = next
  rootEl.value?.querySelector<HTMLElement>(`[data-search-tab="${next}"]`)?.focus()
}

// Switching the draft mode must not change the displayed results or the saved view.
const any = ref(false)
const q = ref('')
const author = ref('')
const queryEl = ref<HTMLInputElement | null>(null)
const bangs = useBangList(queryEl, q)
// The words of the search hold both, so a link and a Saved View keep them.
const kindOf = (kind: 'format' | 'type') => computed({
  get: () => chosenKind(q.value, kind),
  set: (value) => { q.value = withKind(q.value, kind, value) },
})
const format = kindOf('format')
const docType = kindOf('type')
const publisher = ref('')
const onPaper = ref(false)
const place = ref('')

interface Criterion {
  readonly key: string
  readonly icon: string
  readonly label: string
  readonly value: string
  /** The filter it is, or the free text that stays without it. */
  readonly field?: Exclude<SearchCriterion, 'q'>
  readonly q?: string
}

const criteria = computed(() => {
  const applied = request.value
  if (applied.tag) return []
  const { text, clauses } = parseBangs(applied.q)
  const ofText = applied.any
    ? { icon: 'layers', label: t('search.allLabel') }
    : { icon: 'fileText', label: t('search.keywordsLabel') }
  const all: Criterion[] = [
    { key: 'q', ...ofText, value: text, q: clauses.length ? withoutPart(applied.q, null) : '' },
    ...clauses.map((clause, at) => {
      const { icon, label } = bangOf(clause.kind)
      return { key: `${clause.kind}-${at}`, icon, label: t(label), value: clauseText(clause), q: withoutPart(applied.q, at) }
    }),
    { key: 'author', field: 'author', icon: 'user', label: t('search.author'), value: applied.author },
    { key: 'publisher', field: 'publisher', icon: 'building-2', label: t('search.publisher'), value: applied.publisher },
    { key: 'copy_kind', field: 'copy_kind', icon: 'book', label: t('search.copy'), value: applied.copy_kind && t('search.onPaper') },
    { key: 'copy_place', field: 'copy_place', icon: 'map-pin', label: t('search.place'), value: applied.copy_place },
  ]
  return all.filter(({ value }) => value)
})
// Only show chips for metadata filters and bangs. The heading already names a standalone query.
const filtered = computed(() => criteria.value.some(({ key }) => key !== 'q'))
const hints = computed(() => request.value.tag ? '' : bangHints(request.value.q).join(' '))
const changed = computed(() => any.value !== request.value.any || q.value !== request.value.q ||
  author.value !== request.value.author || publisher.value !== request.value.publisher ||
  onPaper.value !== !!request.value.copy_kind || (onPaper.value && place.value !== request.value.copy_place))

const hasInput = computed(() => !!(q.value.trim() || (!any.value && (author.value.trim() || publisher.value.trim() || onPaper.value))))
const clearQueryLabel = computed(() => t('search.removeFilter', {
  field: request.value.any ? t('search.allLabel') : t('search.keywordsLabel'),
  value: request.value.q,
}))
const canSearchAll = computed(() => !request.value.any && !!request.value.q)

const { status: sourceStatus, view: sourceView, reload: reloadSource } = useSourceView(() => props.projection.source)
const updateError = shallowRef<LiveText>(NO_TEXT)
const applied = computed(() => {
  const parsed = definitionFromRoute(request.value)
  return parsed.ok ? parsed.definition : null
})
const canUpdateView = computed(() => !!sourceView.value && !!applied.value &&
  !sameSearch(applied.value, sourceView.value.search))

function updateView(): void {
  const view = sourceView.value
  if (!view) return
  void withBusy('update-view', async () => {
    updateError.value = NO_TEXT
    const outcome = await props.intents.updateView(view, request.value)
    if (outcome.status === 'deleted') {
      sourceView.value = null
      sourceStatus.value = 'deleted'
    }
    if (outcome.status === 'error') updateError.value = outcome.message
    if (outcome.status !== 'conflict') return
    const { current } = outcome
    sourceView.value = current
    updateError.value = () => t('search.viewChanged', { name: current.name, summary: summaryText(current.search) })
  })
}

function retry(): void {
  void withBusy('retry', () => props.intents.retry())
}

function broaden(): void {
  props.intents.run({ any: true, q: request.value.q, author: '', publisher: '', copy_kind: '', copy_place: '' })
}

function removeCriterion({ field, q }: Pick<Criterion, 'field' | 'q'>): void {
  if (busy.value || changed.value) return
  if (q) props.intents.run({ ...request.value, q })
  else props.intents.removeCriterion(request.value, field ?? 'q')
}

function clearAll(): void {
  if (!busy.value && !changed.value) props.intents.clear()
}

function resetDraft(): void {
  any.value = request.value.any
  q.value = request.value.q
  author.value = request.value.author
  publisher.value = request.value.publisher
  onPaper.value = !!request.value.copy_kind
  place.value = request.value.copy_place
}

// A results refresh can present a fresh request object for the same submitted search.
watch(
  [
    () => request.value.any,
    () => request.value.q,
    () => request.value.author,
    () => request.value.publisher,
    () => request.value.copy_kind,
    () => request.value.copy_place,
    () => request.value.tag,
  ],
  resetDraft,
  { immediate: true },
)

async function restoreDraft(): Promise<void> {
  if (busy.value) return
  resetDraft()
  await nextTick()
  rootEl.value?.querySelector<HTMLInputElement>('.search-advanced__query input')?.focus()
}

function run(event?: KeyboardEvent): void {
  if (busy.value || !hasInput.value || event?.isComposing || event?.repeat || event?.defaultPrevented) return
  props.intents.run({
    any: any.value,
    q: q.value,
    author: author.value,
    publisher: publisher.value,
    copy_kind: onPaper.value ? 'paper' : '',
    copy_place: place.value,
  })
}

function onQueryKeydown(event: KeyboardEvent): void {
  if (bangs.onKeydown(event)) return
  if (event.key === 'Enter') run(event)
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
      <div v-if="projection.source" class="meta-row search-source" role="status" data-search-source-view>
        <template v-if="sourceStatus === 'deleted'">{{ t('search.fromViewDeleted') }}</template>
        <template v-else-if="sourceStatus === 'failed'">
          {{ t('savedViews.loadFailed') }}
          <PrksButton icon="rotate-ccw" size="sm" variant="ghost" @click="reloadSource">{{ t('common.action.retry') }}</PrksButton>
        </template>
        <template v-else>
          <span>{{ t('search.fromView') }}</span>
          <a v-if="sourceView" :href="`#/views/${encodeURIComponent(sourceView.id)}`">{{ sourceView.name }}</a>
          <span v-else>{{ t('common.status.loading') }}</span>
        </template>
      </div>
      <div class="search-heading">
        <h1 class="prks-page-title" :class="{ 'prks-sr-only': filtered }" :title="title">{{ title }}</h1>
        <div v-if="filtered" class="search-criteria" role="group" :aria-label="t('search.applied')">
          <PrksButton
            v-for="criterion in criteria"
            :key="criterion.key"
            :data-search-remove="criterion.key"
            :icon="criterion.icon"
            size="sm"
            :disabled="busy || changed"
            :aria-label="t('search.removeFilter', { field: criterion.label, value: criterion.value })"
            :title="t('search.appliedFilter', { field: criterion.label, value: criterion.value })"
            @click="removeCriterion(criterion)"
          >
            <span class="search-criteria__value">{{ criterion.value }}</span>
            <PrksIcon v-if="!changed" name="x" />
          </PrksButton>
        </div>
        <PrksButton
          v-if="changed"
          icon="rotate-ccw"
          size="sm"
          variant="ghost"
          :disabled="busy"
          data-search-reset
          @click="restoreDraft"
        >{{ t('search.resetDraft') }}</PrksButton>
        <PrksButton
          v-else-if="criteria.length > 1"
          icon="eraser"
          size="sm"
          variant="ghost"
          :disabled="busy"
          data-search-clear
          @click="clearAll"
        >{{ t('search.clearAll') }}</PrksButton>
        <PrksButton
          v-else-if="request.q && !request.tag && !filtered"
          icon="x"
          size="sm"
          variant="ghost"
          :disabled="busy"
          data-search-remove="q"
          :aria-label="clearQueryLabel"
          :compact-label="clearQueryLabel"
          @click="removeCriterion({})"
        />
      </div>
      <div v-show="submitted" class="page-header__title-row">
        <PrksScopeLine
            v-show="!hasTabs && (!failed || busy)"
            :total="scopeTotal"
            :label="scopeLabel"
            :text="busy ? t('common.status.loading') : undefined"
          />
        <div class="page-header__actions">
          <PrksWorkSort v-show="tab === 'files'" list="search" :count="fileTotal" />
          <div v-show="tab === 'files' && fileTotal" ref="modeHost" class="work-html-slot" data-prks-search-mode-host></div>
          <PrksButton
            v-if="sourceView && canUpdateView"
            icon="check"
            data-search-update-view
            :disabled="busy || changed"
            :busy="actionBusy('update-view')"
            :busy-label="t('common.status.saving')"
            :title="t('search.updateViewHint', { name: sourceView.name })"
            @click="updateView"
          >{{ t('search.updateView') }}</PrksButton>
          <PrksButton
            v-if="submitted"
            id="prks-save-view-btn"
            icon="bookmark"
            :busy="busy"
            :compact-label="sourceView ? t('search.saveNewView') : t('search.saveView')"
            @click="intents.saveView()"
          />
          <fieldset v-show="tab === 'files' && fileTotal" data-prks-work-selection-host :disabled="busy"></fieldset>
        </div>
      </div>
      <PrksInlineMessage v-if="updateError()" tone="error" status data-search-update-error>{{ updateError() }}</PrksInlineMessage>
      <PrksInlineMessage v-if="hints" status data-search-bang-hints>{{ hints }}</PrksInlineMessage>
      <!-- A finished update leaves this page, so a draft typed meanwhile would be lost. -->
      <div v-if="showForm" class="search-advanced" :inert="actionBusy('update-view') || undefined" :class="{ 'search-advanced--all': any, 'search-advanced--listing': bangs.open.value }" role="search">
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
        <div class="search-advanced__query search-query">
          <label class="tag-add-shell">
            <span class="tag-add-shell__field">
              <PrksIcon class="tag-add-shell__icon" :name="any ? 'layers' : 'fileText'" />
              <input
                :id="any ? 'search-any-input' : 'search-q-input'"
                ref="queryEl"
                v-model="q"
                type="search"
                enterkeyhint="search"
                class="tag-add-shell__input"
                :placeholder="any ? t('search.allPlaceholder') : t('search.keywordsPlaceholder')"
                maxlength="500"
                autocomplete="off"
                :aria-label="any ? t('search.allLabel') : t('search.keywordsLabel')"
                v-bind="bangs.field.value"
                @input="bangs.look"
                @click="bangs.look"
                @keyup.left.right.home.end="bangs.look"
                @blur="bangs.close"
                @keydown="onQueryKeydown"
              />
            </span>
          </label>
          <SearchBangList :bangs="bangs" />
        </div>
        <template v-if="!any">
          <label class="tag-add-shell search-advanced__author">
            <span class="tag-add-shell__field">
              <PrksIcon class="tag-add-shell__icon" name="user" />
              <input
                id="search-author-input"
                v-model="author"
                type="search"
                enterkeyhint="search"
                class="tag-add-shell__input"
                :placeholder="t('search.author')"
                :title="t('search.authorPlaceholder')"
                maxlength="200"
                autocomplete="off"
                :aria-label="t('search.authorLabel')"
                @keydown.enter="run($event)"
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
                enterkeyhint="search"
                class="tag-add-shell__input"
                :placeholder="t('search.publisher')"
                :title="t('search.publisherPlaceholder')"
                maxlength="200"
                autocomplete="off"
                :aria-label="t('search.publisherLabel')"
                @keydown.enter="run($event)"
              />
            </span>
          </label>
        </template>
        <div class="search-advanced__copy">
          <PrksKindSelects v-model:format="format" v-model:type="docType" />
          <label v-if="!any" class="search-advanced__paper">
            <input id="search-paper-input" v-model="onPaper" type="checkbox" @keydown.enter="run($event)">
            {{ t('search.onPaper') }}
          </label>
          <label v-if="!any && onPaper" class="tag-add-shell search-advanced__place">
            <span class="tag-add-shell__field">
              <PrksIcon class="tag-add-shell__icon" name="map-pin" />
              <input
                id="search-place-input"
                v-model="place"
                type="search"
                enterkeyhint="search"
                class="tag-add-shell__input"
                :placeholder="t('search.placePlaceholder')"
                maxlength="200"
                autocomplete="off"
                :aria-label="t('search.placeLabel')"
                @keydown.enter="run($event)"
              />
            </span>
          </label>
        </div>
        <PrksButton
          id="search-run-btn"
          class="search-advanced__submit"
          icon="search"
          :busy="busy"
          variant="primary"
          :compact-label="t('search.search')"
          :disabled="!hasInput"
          @click="run()"
        />
      </div>
    </div>
    <div v-if="hasTabs" class="prks-tabs search-tabs" role="tablist" :aria-label="t('search.tabs.label')" @keydown="onTabKey">
      <button
        v-for="each in tabs"
        :id="`${domId}-${each.id}`"
        :key="each.id"
        type="button"
        class="prks-tab"
        :class="{ 'is-active': tab === each.id }"
        role="tab"
        :data-search-tab="each.id"
        :aria-selected="tab === each.id"
        :aria-controls="`${domId}-${each.id}-results`"
        :tabindex="tab === each.id ? undefined : -1"
        @click="chosen = each.id"
      >
        {{ each.label }} <span v-if="each.count !== null" class="search-tabs__count">{{ formatters().number(each.count) }}</span>
      </button>
    </div>
    <SearchHighlights
      v-if="asked.highlights"
      v-show="tab === 'highlights'"
      :id="`${domId}-highlights-results`"
      v-model:count="highlightCount"
      role="tabpanel"
      :aria-labelledby="`${domId}-highlights`"
      :search="request.q"
      :any="request.any"
      :generation="projection.generation"
      :open="intents.openHighlight"
    />
    <SearchNotes
      v-if="asked.notes"
      v-show="tab === 'notes'"
      :id="`${domId}-notes-results`"
      v-model:count="noteCount"
      role="tabpanel"
      :aria-labelledby="`${domId}-notes`"
      :search="request.q"
      :any="request.any"
      :generation="projection.generation"
    />
    <div
      v-if="submitted"
      v-show="tab === 'files'"
      :id="`${domId}-files-results`"
      :role="hasTabs ? 'tabpanel' : undefined"
      :aria-labelledby="hasTabs ? `${domId}-files` : undefined"
    >
      <SearchResultsCollection
        :projection="projection.results"
        :words="request.q"
        sort-list="search"
        :retrying="busy || actionBusy('retry')"
        @retry="retry"
      >
        <template v-if="showForm" #empty>
          <PrksPictureState
            picture="shelf-search"
            :heading="t('search.noMatch.heading', { query: request.q || request.author || request.publisher || request.copy_place || t('search.onPaper') })"
            :message="t(canSearchAll ? 'search.noMatch.message' : 'search.noMatch.messageAll')"
            data-search-empty
          >
            <PrksButton v-if="canSearchAll" variant="primary" :disabled="busy || changed" data-search-broaden @click="broaden">{{ t('search.noMatch.all') }}</PrksButton>
            <PrksButton :disabled="busy" @click="intents.clear()">{{ t('common.clearSearch') }}</PrksButton>
          </PrksPictureState>
        </template>
      </SearchResultsCollection>
    </div>
  </div>
</template>

<style scoped>
/* The tabs keep their own width: two of them do not fill a wide page. */
.search-tabs { justify-content: flex-start; padding: 0; margin-bottom: var(--space-md); }
.search-tabs .prks-tab { flex: none; padding-inline: var(--space-md); font-size: var(--text-sm); }
.search-tabs__count { color: var(--text-secondary); font-weight: var(--weight-normal); }
.search-source,
[data-search-update-error],
[data-search-bang-hints] { grid-column: 1 / -1; }
.search-query { position: relative; min-width: 0; }
.search-query > .tag-add-shell { display: block; height: 100%; }
.search-source {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
  min-width: 0;
  overflow-wrap: anywhere;
}
.search-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
  min-width: 0;
}
.search-heading .prks-page-title:not(.prks-sr-only) {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
@container search-view (max-width: 35rem) {
  .search-heading .prks-page-title:not(.prks-sr-only) { flex: 1; }
}
.search-heading > .prks-btn--compact {
  flex: none;
  min-width: var(--control-height-md);
  min-height: var(--control-height-md);
  padding-inline: 0;
}
.search-criteria {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
  min-width: 0;
}
.search-criteria .prks-btn {
  min-width: 0;
  max-width: 100%;
  gap: var(--space-xs);
  padding-inline: var(--space-xs);
}
.search-heading > .prks-btn:not(.prks-btn--compact) {
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}
.search-advanced__copy {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  min-width: 0;
}
.search-advanced__paper {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  min-height: var(--control-height-md);
  font-size: var(--text-sm);
}
.search-advanced__place { flex: 1 1 14rem; min-width: 0; max-width: 32rem; }
.search-criteria__value {
  min-width: 0;
  max-width: 20ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-prks-search-view] :deep([data-prks-search-results] > .prks-inline-message) {
  grid-column: 1 / -1;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .search-source > :is(a, .prks-btn) { display: inline-flex; align-items: center; min-height: 44px; }
  .search-heading > .prks-btn:has(svg),
  .search-criteria .prks-btn { min-height: 44px; min-width: 44px; }
  .search-advanced__paper { min-height: 44px; }
  .search-advanced .tag-add-shell__input { font-size: max(1rem, 16px); }
  /* The pane is as high as its content here and would cut a list that hangs from the field. */
  .search-advanced--listing { align-items: start; }
  .search-advanced--listing .tag-add-shell__field { min-height: 44px; }
  .search-query > .search-bangs { position: static; display: block; }
}
</style>
