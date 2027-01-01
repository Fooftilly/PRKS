<script setup lang="ts">
/** The dictionaries behind "Look up" in the PDF reader (#2349): what they cost, their download and their removal. */
import { computed, nextTick, ref, shallowRef } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { addDictionary, listDictionaries, removeDictionary, type Dictionary } from '../../api/dictionaries'
import { requestFailureText } from '../../api/failure-text'
import { newDomId } from '../../components/dom-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { useConnected } from '../../components/use-connected'
import { formatters, t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { prksQueryKeys } from '../../query/keys'
import { failureText, languageName } from '../look-up/labels'
import { settingsActiveCategory, settingsOpen } from './navigation'
import { retryWithFocus } from './retryFocus'
import { formatStorageBytes } from './storage-labels'

defineProps<{ owns: boolean }>()

const POLL_MS = 1500
const queries = useQueryClient()
const heading = newDomId()
const root = ref<HTMLElement | null>(null)
const failure = shallowRef<LiveText | null>(null)
const busy = ref('')

const loading = (row: Dictionary): boolean => row.state === 'loading'
const shown = computed(() => settingsOpen.value && settingsActiveCategory.value === 'reading')
const query = useQuery<Dictionary[]>({
  queryKey: prksQueryKeys.dictionaries.list(),
  enabled: shown,
  // Another session can have changed the list since it was last shown.
  staleTime: 0,
  refetchInterval: ({ state }) => (state.data?.some(loading) ? POLL_MS : false),
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => listDictionaries(signal),
})
useConnected(() => {
  if (shown.value && query.isFetched.value) void query.refetch()
})
const rows = computed(() => query.data.value ?? [])

const nameOf = (row: Dictionary): string => languageName(row.language)

function about(row: Dictionary): string {
  const stored = formatStorageBytes(row.stored_bytes)
  if (row.state !== 'ready') return t('dictionary.settings.size', { download: formatStorageBytes(row.download_bytes), stored })
  const words = t('dictionary.settings.ready', { count: row.entries, stored })
  const day = row.published && formatters().date(row.published)
  return day ? `${words}, ${t('dictionary.settings.published', { date: day })}` : words
}

function progress(row: Dictionary): string {
  if (!row.read_bytes) return t('dictionary.settings.waiting')
  if (row.read_bytes >= row.total_bytes) return t('dictionary.settings.finishing')
  return t('dictionary.settings.loading', { read: formatStorageBytes(row.read_bytes), total: formatStorageBytes(row.total_bytes) })
}

async function change(row: Dictionary, run: typeof addDictionary): Promise<void> {
  if (busy.value) return
  busy.value = row.language
  failure.value = null
  try {
    await run(row.language)
  } catch (error) {
    failure.value = requestFailureText(error, () => t('dictionary.settings.unreachable'))
  } finally {
    // Also after a failure: a lost answer does not say whether the change was made.
    await queries.invalidateQueries({ queryKey: prksQueryKeys.dictionaries.all() })
    busy.value = ''
  }
  // The button of the last state is gone.
  await nextTick()
  root.value?.querySelector<HTMLElement>(`[data-prks-dictionary="${row.language}"] button`)?.focus()
}

async function remove(row: Dictionary): Promise<void> {
  const yes = await window.prksConfirmDestructive?.({
    title: t('dictionary.settings.removeTitle'),
    message: t('dictionary.settings.removeMessage', { language: nameOf(row) }),
    confirmLabel: t('dictionary.settings.removeAction'),
  })
  if (yes) await change(row, removeDictionary)
}
</script>

<template>
  <section ref="root" class="prks-settings-section" :aria-labelledby="heading">
    <PrksSectionHeader :id="heading">
      {{ t('dictionary.settings.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <p class="prks-settings-hint">{{ t(owns ? 'dictionary.settings.hint' : 'dictionary.settings.readerHint') }}</p>
    <PrksInlineMessage v-if="failure" tone="error" status>{{ failure() }}</PrksInlineMessage>
    <template v-if="query.isError.value && !rows.length">
      <PrksInlineMessage tone="error" status>{{ t('dictionary.settings.unread') }}</PrksInlineMessage>
      <div class="prks-form-actions">
        <PrksButton icon="rotate-ccw" :busy="query.isFetching.value" @click="retryWithFocus($event, query.refetch)">
          {{ t('dictionary.retry') }}
        </PrksButton>
      </div>
    </template>
    <ul v-if="rows.length" class="prks-dictionaries">
      <li v-for="row in rows" :key="row.language" :data-prks-dictionary="row.language" :data-prks-dictionary-state="row.state">
        <div class="prks-dictionaries__text">
          <strong>{{ nameOf(row) }}</strong>
          <span>{{ t(row.language === 'en' ? 'dictionary.settings.englishUse' : 'dictionary.settings.serboCroatianUse') }}</span>
          <template v-if="loading(row)">
            <progress :max="row.total_bytes" :value="row.read_bytes || undefined" :aria-label="t('dictionary.settings.progress', { language: nameOf(row) })"></progress>
            <span>{{ progress(row) }}</span>
          </template>
          <span v-else>{{ about(row) }}</span>
          <PrksInlineMessage v-if="row.error" tone="error" status>{{ failureText(row.error) }}</PrksInlineMessage>
        </div>
        <template v-if="owns">
          <PrksButton
            v-if="loading(row)" icon="x" :busy="busy === row.language"
            :aria-label="t('dictionary.settings.cancelNamed', { language: nameOf(row) })" @click="change(row, removeDictionary)"
          >
            {{ t('dictionary.settings.cancel') }}
          </PrksButton>
          <PrksButton
            v-else-if="row.state === 'ready'" variant="quiet-danger" icon="trash" :busy="busy === row.language"
            :compact-label="t('dictionary.settings.remove', { language: nameOf(row) })" @click="remove(row)"
          />
          <PrksButton
            v-else icon="download" :busy="busy === row.language"
            :aria-label="t('dictionary.settings.downloadNamed', { language: nameOf(row) })" @click="change(row, addDictionary)"
          >
            {{ t(row.state === 'failed' ? 'dictionary.retry' : 'dictionary.settings.download') }}
          </PrksButton>
        </template>
      </li>
    </ul>
    <I18nText tag="p" keypath="dictionary.settings.source" class="prks-settings-hint">
      <template #wiktionary>
        <a href="https://en.wiktionary.org/" target="_blank" rel="noopener noreferrer">{{ t('dictionary.settings.wiktionary') }}</a>
      </template>
      <template #kaikki><a href="https://kaikki.org/" target="_blank" rel="noopener noreferrer">{{ t('dictionary.settings.kaikki') }}</a></template>
      <template #licence>
        <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener noreferrer">{{ t('dictionary.settings.licence') }}</a>
      </template>
    </I18nText>
  </section>
</template>

<style scoped>
.prks-dictionaries {
  display: flex;
  flex-direction: column;
  margin: var(--space-sm) 0;
  padding: 0;
  list-style: none;
}
.prks-dictionaries > li {
  display: flex;
  align-items: center;
  gap: var(--space-md);
  padding: var(--space-sm) 0;
  border-top: 1px solid var(--border);
}
.prks-dictionaries__text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.prks-dictionaries__text strong { font-size: var(--text-md); color: var(--text-primary); }
.prks-dictionaries__text progress { width: 100%; }
</style>
