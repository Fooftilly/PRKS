<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { t } from '../../i18n'
import SearchResultsCollection from './SearchResultsCollection.vue'
import type { SearchIntents } from './intents'
import { searchTitle, type SearchRouteProjection } from './projection'

const props = defineProps<{
  projection: SearchRouteProjection
  intents: SearchIntents
}>()

const rootEl = ref<HTMLElement | null>(null)
const modeHost = ref<HTMLElement | null>(null)

const request = computed(() => props.projection.request)
const title = computed(() => searchTitle(request.value))
const showForm = computed(() => !request.value.tag)
const searchIcon = computed(() => window.prksTagSearchIconHtml?.() ?? '')
const scopeTotal = computed(() => props.projection.results.rows.length)
const scopeLabel = computed(() => t('search.result', { count: scopeTotal.value }))

const q = ref('')
const author = ref('')
const publisher = ref('')

function resetDraft(): void {
  q.value = request.value.q
  author.value = request.value.author
  publisher.value = request.value.publisher
}

resetDraft()
watch(request, resetDraft)

function run(): void {
  props.intents.run({
    any: request.value.any,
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
      <div class="page-header__title-row">
        <h2 class="prks-page-title">{{ title }}</h2>
        <div class="page-header__actions">
          <div ref="modeHost" class="work-html-slot" data-prks-search-mode-host></div>
          <PrksButton
            v-if="projection.canOfferSave"
            id="prks-save-view-btn"
            @click="intents.saveView()"
          >
            {{ t('search.saveView') }}
          </PrksButton>
        </div>
      </div>
      <PrksScopeLine :total="scopeTotal" :label="scopeLabel" />
      <div v-if="showForm" class="search-advanced" role="search">
        <div v-if="request.any" class="search-advanced__row">
          <label class="search-advanced__label" for="search-any-input">{{ t('search.all') }}</label>
          <div class="tag-add-shell">
            <div class="tag-add-shell__field">
              <span class="work-html-slot" v-html="searchIcon"></span>
              <input
                id="search-any-input"
                v-model="q"
                type="search"
                class="tag-add-shell__input"
                :placeholder="t('search.allPlaceholder')"
                maxlength="500"
                autocomplete="off"
                :aria-label="t('search.allLabel')"
                @keydown.enter="run"
              />
            </div>
          </div>
        </div>
        <template v-else>
          <div class="search-advanced__row">
            <label class="search-advanced__label" for="search-q-input">{{ t('search.keywords') }}</label>
            <div class="tag-add-shell">
              <div class="tag-add-shell__field">
                <span class="work-html-slot" v-html="searchIcon"></span>
                <input
                  id="search-q-input"
                  v-model="q"
                  type="search"
                  class="tag-add-shell__input"
                  :placeholder="t('search.keywordsPlaceholder')"
                  maxlength="500"
                  autocomplete="off"
                  :aria-label="t('search.keywordsLabel')"
                  @keydown.enter="run"
                />
              </div>
            </div>
          </div>
          <div class="search-advanced__row">
            <label class="search-advanced__label" for="search-author-input">{{ t('search.author') }}</label>
            <div class="tag-add-shell">
              <div class="tag-add-shell__field">
                <span class="work-html-slot" v-html="searchIcon"></span>
                <input
                  id="search-author-input"
                  v-model="author"
                  type="search"
                  class="tag-add-shell__input"
                  :placeholder="t('search.authorPlaceholder')"
                  maxlength="200"
                  autocomplete="off"
                  :aria-label="t('search.authorLabel')"
                  @keydown.enter="run"
                />
              </div>
            </div>
          </div>
          <div class="search-advanced__row">
            <label class="search-advanced__label" for="search-publisher-input">{{ t('search.publisher') }}</label>
            <div class="tag-add-shell">
              <div class="tag-add-shell__field">
                <span class="work-html-slot" v-html="searchIcon"></span>
                <input
                  id="search-publisher-input"
                  v-model="publisher"
                  type="search"
                  class="tag-add-shell__input"
                  :placeholder="t('search.publisherPlaceholder')"
                  maxlength="200"
                  autocomplete="off"
                  :aria-label="t('search.publisherLabel')"
                  @keydown.enter="run"
                />
              </div>
            </div>
          </div>
        </template>
        <PrksButton id="search-run-btn" class="search-advanced__submit" @click="run">
          {{ t('search.search') }}
        </PrksButton>
      </div>
    </div>
    <SearchResultsCollection :projection="projection.results" />
  </div>
</template>
