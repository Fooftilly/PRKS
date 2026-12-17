<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { formatters, t } from '../../i18n'
import { accountNoticeText, dismissAccountNotices, listAccountNotices, type AccountNotice } from '../../api/account'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { prksQueryKeys } from '../../query/keys'
import { settingsActiveCategory, settingsOpenCount } from './navigation'

/**
 * Security notices (ASVS 6.3.5, 6.3.7): failed and partial sign-ins, sign-ins
 * from a new browser, and changes to the password, passkeys and recovery
 * codes, until the user dismisses them. A dismissal names the versions
 * shown, so a notice repeated since stays.
 */
const queryClient = useQueryClient()
const list = useQuery({
  queryKey: prksQueryKeys.account.notices(),
  enabled: computed(() => settingsActiveCategory.value === 'account'),
  staleTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => listAccountNotices(signal),
})

// Settings keeps this panel mounted, so read again when the category or the modal reopens.
function readBefore(): boolean {
  return list.data.value !== undefined || list.isError.value
}
watch(settingsActiveCategory, (now, before) => {
  if (now === 'account' && before !== 'account' && readBefore()) void list.refetch()
})
watch(settingsOpenCount, () => {
  if (settingsActiveCategory.value === 'account' && readBefore()) void list.refetch()
})

const notices = computed<AccountNotice[]>(() => list.data.value?.notices ?? [])
const busy = ref(false)
// A lost answer may hide a dismissal that committed: the error stays only while a version it named is listed.
const unconfirmed = ref<readonly number[]>([])
const error = computed(() =>
  notices.value.some((notice) => unconfirmed.value.includes(notice.version)) ? t('account.notices.dismissFailed') : '',
)

function text(notice: AccountNotice): string {
  return accountNoticeText(notice, formatters().dateTime(notice.lastAt) || notice.lastAt)
}

async function dismiss(): Promise<void> {
  const shown = notices.value
  if (busy.value || shown.length === 0) return
  busy.value = true
  unconfirmed.value = []
  try {
    await dismissAccountNotices(shown)
  } catch {
    unconfirmed.value = shown.map((notice) => notice.version)
  } finally {
    busy.value = false
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.notices() })
  }
}
</script>

<template>
  <section class="prks-settings-section" aria-labelledby="prks-settings-notices-heading">
    <PrksSectionHeader id="prks-settings-notices-heading">{{ t('account.notices.title') }}</PrksSectionHeader>
    <template v-if="list.isError.value">
      <PrksInlineMessage tone="error" status>{{ t('account.notices.loadFailed') }}</PrksInlineMessage>
      <PrksButton variant="secondary" @click="list.refetch()">{{ t('account.notices.retry') }}</PrksButton>
    </template>
    <p v-else-if="list.isPending.value" class="prks-settings-hint" aria-live="polite">
      {{ t('account.notices.loading') }}
    </p>
    <p v-else-if="notices.length === 0" class="prks-settings-hint">{{ t('account.notices.none') }}</p>
    <template v-else>
      <ul id="prks-account-notices">
        <li v-for="notice in notices" :key="notice.kind" :data-notice-kind="notice.kind">{{ text(notice) }}</li>
      </ul>
      <p class="prks-settings-hint">{{ t('account.notices.hint') }}</p>
      <div class="prks-form-actions">
        <PrksButton
          id="prks-account-notices-dismiss"
          variant="secondary"
          :busy="busy"
          :busy-label="t('account.notices.dismissing')"
          @click="dismiss"
        >
          {{ t('account.notices.dismiss') }}
        </PrksButton>
      </div>
    </template>
    <PrksInlineMessage v-if="error" tone="error" status>{{ error }}</PrksInlineMessage>
  </section>
</template>
