<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query'
import { computed, watch } from 'vue'
import { serverExplanation } from '../../api/http'
import { getStorageUse, type StorageKind } from '../../api/storage-use'
import { PROCESSING_LINK } from '../../app-shell/catalog'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { t, type PlainMessageKey } from '../../i18n'
import { prksQueryKeys } from '../../query/keys'
import { formatStorageBytes } from './storage-labels'

/** The space of this Library's files, by kind, and its largest files. Read again each time `asked` changes. */
const props = defineProps<{ asked: number }>()

const query = useQuery({
  queryKey: prksQueryKeys.storageStatus.use(),
  staleTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => getStorageUse(signal),
})
watch(() => props.asked, () => void query.refetch())

const use = computed(() => (query.error.value ? null : query.data.value))
const total = computed(() => use.value?.kinds.reduce((sum, { bytes }) => sum + bytes, 0) ?? 0)

const KIND_LABELS: Record<StorageKind, PlainMessageKey> = {
  pdf: 'settings.storage.use.pdf',
  video: 'settings.storage.use.video',
  sound: 'settings.storage.use.sound',
  picture: 'settings.storage.use.picture',
  ebook: 'settings.storage.use.ebook',
  text: 'settings.storage.use.text',
  file: 'settings.storage.use.file',
  other: 'settings.storage.use.other',
}
</script>

<template>
  <section class="prks-settings-section" aria-labelledby="prks-settings-storage-use-heading">
    <PrksSectionHeader id="prks-settings-storage-use-heading">{{ t('settings.storage.use.heading') }}</PrksSectionHeader>
    <PrksInlineMessage v-if="query.error.value" tone="error" status>{{ serverExplanation(query.error.value) || t('settings.storage.use.failed') }}</PrksInlineMessage>
    <template v-else-if="use">
      <dl id="prks-storage-use" class="prks-storage-facts prks-storage-facts--amounts">
        <div v-for="row in use.kinds" :key="row.kind" class="prks-storage-facts__row" :data-prks-storage-kind="row.kind">
          <dt>{{ t(KIND_LABELS[row.kind]) }} <span class="prks-storage-facts__note">{{ t('settings.storage.use.files', { count: row.files }) }}</span></dt>
          <dd>{{ formatStorageBytes(row.bytes) }}</dd>
        </div>
        <div class="prks-storage-facts__row" data-prks-storage-kind="total">
          <dt>{{ t('settings.storage.use.total') }}</dt>
          <dd>{{ formatStorageBytes(total) }}</dd>
        </div>
      </dl>
      <template v-if="use.largest.length">
        <h5 id="prks-storage-largest-heading" class="prks-storage-largest__heading">{{ t('settings.storage.use.largest') }}</h5>
        <ul id="prks-storage-largest" class="prks-storage-largest" aria-labelledby="prks-storage-largest-heading">
          <li v-for="(file, at) in use.largest" :key="at">
            <span class="prks-storage-largest__file">
              <a v-if="file.work_id" :href="`#/works/${encodeURIComponent(file.work_id)}`">{{ file.title }}</a>
              <template v-else>{{ file.title }} <a :href="PROCESSING_LINK.href">{{ t('settings.storage.use.waits') }}</a></template>
            </span>
            <span class="prks-storage-largest__size">{{ formatStorageBytes(file.bytes) }}</span>
          </li>
        </ul>
      </template>
      <template v-if="use.left_out.length">
        <h5 id="prks-storage-left-out-heading" class="prks-storage-largest__heading">{{ t('settings.storage.use.leftOut') }}</h5>
        <p class="prks-settings-hint">{{ t('settings.storage.use.leftOutHint') }}</p>
        <ul id="prks-storage-left-out" class="prks-storage-largest" aria-labelledby="prks-storage-left-out-heading">
          <li v-for="file in use.left_out" :key="file.work_id">
            <a class="prks-storage-largest__file" :href="`#/works/${encodeURIComponent(file.work_id)}`">{{ file.title }}</a>
            <span class="prks-storage-largest__size">{{ formatStorageBytes(file.bytes) }}</span>
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>
