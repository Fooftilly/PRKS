<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatters, t } from '../i18n'
import PrksButton from './PrksButton.vue'
import PrksLinkButton from './PrksLinkButton.vue'
import PrksPictureState from './PrksPictureState.vue'
import { missingRecordText, type MissingRecord } from './page-state'
import { useConnected } from './use-connected'

/**
 * The whole page area when a page cannot be shown.
 *
 * - `offline`: a page that needs the server, or its answer
 * - `unsaved`: a record that this device has no copy of
 * - `missing`: the server says that there is no such record or address
 * - `failed`: the server or PRKS had an error
 */
const props = withDefaults(defineProps<{
  kind: 'offline' | 'unsaved' | 'missing' | 'failed'
  /** What happened, with the name of the page or the kind of record. */
  reason: string
  /** The page that did not open, for `offline` and `failed`. */
  page?: string
  /** For `missing`: the kind of record. */
  record?: MissingRecord
  /** For `missing`: an address that belongs to no page. */
  address?: string
  /** For `missing`: the list that a record of this kind is in. */
  list?: { label: string; href: string }
  /** For a page with its own read. It must also read again on a reconnect. */
  onRetry?: () => void
  /** `h2` below the title of a page that keeps its header. */
  level?: 'h1' | 'h2'
}>(), { level: 'h1', page: undefined, record: undefined, address: undefined, list: undefined, onRetry: undefined })

const root = ref<HTMLElement | null>(null)
const at = ref(new Date())
const time = computed(() => formatters().time(at.value))
const waits = computed(() => props.kind === 'offline' || props.kind === 'unsaved')

const connected = useConnected()
const back = ref(false)
watch(connected, (now) => { back.value = now && waits.value })

const heading = computed(() => {
  if (back.value) return t('routes.state.back')
  if (props.kind === 'offline') return t('routes.state.offline')
  if (props.kind === 'unsaved') return t('routes.state.unsaved')
  if (props.kind === 'missing') return t('routes.state.missing')
  return t('routes.state.failed')
})
const message = computed(() => {
  const page = props.page ?? t('routes.state.thisPage')
  if (back.value) return ''
  if (props.kind === 'offline') return t('routes.state.offlineText', { page })
  if (props.kind === 'unsaved') return t('routes.state.unsavedText')
  if (props.kind === 'failed') return t('routes.state.failedText', { page })
  return props.address !== undefined
    ? t('routes.unknown.noPage', { hash: props.address })
    : missingRecordText(props.record ?? 'record')
})

function retry(): void {
  at.value = new Date()
  if (props.onRetry) {
    props.onRetry()
    return
  }
  const pane = window.prksContextFromElement?.(root.value)
  const hash = pane?.lastResolvedRoute?.canonicalHash
  if (pane && hash) window.prksNavigate?.(hash, { replace: true, tabId: pane.tabId })
}
</script>

<template>
  <div
    ref="root"
    class="prks-page-state"
    :data-prks-page-state="kind"
    :data-prks-role="waits && !onRetry ? 'offline-unavailable' : undefined"
  >
    <PrksPictureState
      :level="level"
      :picture="kind === 'missing' ? 'shelf-gap' : 'plug'"
      :heading="heading"
      :message="message"
      :joined="back"
    >
      <template v-if="kind === 'missing'">
        <PrksLinkButton variant="primary" href="#/search">{{ t('routes.search.title') }}</PrksLinkButton>
        <PrksLinkButton :href="list?.href ?? '#/folders'">{{ t('routes.state.openPage', { page: list?.label ?? t('routes.folders.title') }) }}</PrksLinkButton>
      </template>
      <PrksButton v-else :id="kind === 'failed' ? 'prks-route-retry' : 'prks-route-wait-retry'" variant="primary" @click="retry">
        {{ t('routes.state.retry') }}
      </PrksButton>
      <template #note><span>{{ t('routes.state.reason', { reason: reason.replace(/\.$/, ''), time }) }}</span></template>
    </PrksPictureState>
    <slot />
  </div>
</template>
