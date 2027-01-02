<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { getStorageStatus, storageStatusErrorMessage } from '../../api/storage-status'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksDisclosureButton from '../../components/PrksDisclosureButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { prksQueryKeys } from '../../query/keys'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { retryWithFocus } from './retryFocus'
import StorageUse from './StorageUse.vue'
import { formatStorageBytes, storageRows } from './storage-labels'

/**
 * Storage (#720): where the Library's files are, read-only.
 * Under PostgreSQL the folder is paired with the database, so nothing here
 * changes it; the panel says what does. The status names host paths, so the
 * server sends it no-store; TanStack Query keeps it only in memory.
 */
const query = useQuery({
  queryKey: prksQueryKeys.storageStatus.status(),
  // Read only when the owner opens this category, never at Settings start.
  enabled: computed(() => settingsActiveCategory.value === 'storage'),
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => getStorageStatus(signal),
})

// Free space and the counts change while PRKS runs: read again each time the
// category or Settings reopens on it, once a first read has finished.
function readBefore(): boolean {
  return query.data.value !== undefined || query.isError.value
}
watch(settingsActiveCategory, (now, before) => {
  if (now === 'storage' && before !== 'storage' && readBefore()) void query.refetch()
})
const details = ref(false)
watch(settingsOpenCount, () => {
  details.value = false
  if (settingsActiveCategory.value === 'storage' && readBefore()) void query.refetch()
})

// A failed read hides the last answer too: it may belong to another session.
const status = computed(() => (query.error.value ? null : (query.data.value ?? null)))
const rows = computed(() => (status.value ? storageRows(status.value) : null))
const freeSpace = computed(() => {
  const fs = status.value?.filesystem
  if (!fs || fs.free_bytes === null) return t('settings.storage.freeUnknown')
  const free = formatStorageBytes(fs.free_bytes)
  return fs.total_bytes === null
    ? t('settings.storage.free', { free })
    : t('settings.storage.freeOfTotal', { free, total: formatStorageBytes(fs.total_bytes) })
})
const missing = computed(() => status.value?.objects?.missing ?? 0)
const errorText = computed(() => (query.error.value ? storageStatusErrorMessage(query.error.value) : ''))
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.storage.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-storage-heading">
    <div class="prks-installation-actions">
      <PrksSectionHeader id="prks-settings-storage-heading">
        {{ t('settings.storage.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.installation') }}</span>
      </PrksSectionHeader>
      <PrksButton v-if="status" id="prks-storage-refresh" icon="refresh-cw" :compact-label="t('settings.storage.checkAgain')"
        :busy="query.isFetching.value" @click="retryWithFocus($event, query.refetch)" />
    </div>
    <PrksInlineMessage v-if="errorText" tone="error" status>{{ errorText }}</PrksInlineMessage>
    <p v-else-if="query.isPending.value" class="prks-settings-hint" aria-live="polite">{{ t('settings.storage.loading') }}</p>
    <template v-else-if="status && rows">
      <PrksInlineMessage v-if="missing > 0" class="prks-storage-warning" tone="warning" status>
        <PrksIcon name="triangle-alert" size="nav" />
        <span>{{ t('settings.storage.missingFiles', { count: missing }) }}</span>
      </PrksInlineMessage>
      <PrksInlineMessage v-if="status.filesystem.network === 'network'" class="prks-storage-warning" tone="warning" status>
        <PrksIcon name="triangle-alert" size="nav" />
        <span>{{ t('settings.storage.networkWarning') }}</span>
      </PrksInlineMessage>
      <dl id="prks-storage-locations" class="prks-storage-facts">
        <div class="prks-storage-facts__row" data-prks-storage="files">
          <dt>{{ t('settings.storage.libraryFiles') }}</dt>
          <dd>
            <code class="prks-storage-facts__path">{{ status.root.resolved }}</code>
            <I18nText v-if="rows.configuredDiffers" keypath="settings.storage.configuredAs" class="prks-storage-facts__note">
              <template #path><code>{{ status.root.configured }}</code></template>
            </I18nText>
            <span class="prks-storage-facts__note">{{ freeSpace }} · {{ rows.source }}</span>
          </dd>
        </div>
        <div class="prks-storage-facts__row" data-prks-storage="database">
          <dt>{{ t('settings.storage.libraryDatabase') }}</dt>
          <dd>
            {{ rows.database }}
            <span class="prks-storage-facts__note">{{ t('settings.storage.managedByDeployment') }}</span>
          </dd>
        </div>
      </dl>
      <p class="prks-settings-hint">{{ t('settings.storage.intro') }}</p>
    </template>
    <div v-if="errorText" class="prks-form-actions">
      <PrksButton icon="rotate-ccw" :busy="query.isFetching.value" @click="retryWithFocus($event, query.refetch)">{{ t('settings.storage.tryAgain') }}</PrksButton>
    </div>
  </section>
  <StorageUse v-if="status" :asked="query.dataUpdatedAt.value" />
  <section
    v-if="status && rows"
    class="prks-settings-section"
    aria-labelledby="prks-settings-storage-files-heading"
  >
    <PrksSectionHeader id="prks-settings-storage-files-heading">{{ t('settings.storage.filesHeading') }}</PrksSectionHeader>
    <dl id="prks-storage-objects" class="prks-storage-facts">
      <div v-for="row in rows.objects" :key="row.id" class="prks-storage-facts__row" :data-prks-storage="row.id">
        <dt>{{ row.label }}</dt>
        <dd>{{ row.value }}</dd>
      </div>
    </dl>
  </section>
  <section
    v-if="status && rows"
    class="prks-settings-section"
    aria-labelledby="prks-settings-storage-folder-heading"
  >
    <div class="prks-installation-actions">
      <PrksSectionHeader id="prks-settings-storage-folder-heading">{{ t('settings.storage.folderHeading') }}</PrksSectionHeader>
      <PrksDisclosureButton id="prks-storage-details" variant="ghost" controls="prks-storage-folder" :expanded="details" @click="details = !details">
        {{ t('settings.storage.details') }}
      </PrksDisclosureButton>
    </div>
    <dl v-show="details" id="prks-storage-folder" class="prks-storage-facts">
      <div v-for="row in rows.folder" :key="row.id" class="prks-storage-facts__row" :data-prks-storage="row.id">
        <dt>{{ row.label }}</dt>
        <dd>{{ row.value }}</dd>
      </div>
    </dl>
    <p class="prks-settings-hint">{{ t('settings.storage.moveHint') }}</p>
  </section>
</template>
