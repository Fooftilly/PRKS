<script setup lang="ts">
import { useCopyFeedback } from '../copy-feedback'
import { t } from '../../i18n'
import { computed, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import PrksStatusText from '../../components/PrksStatusText.vue'
import { formatPerformanceReport, formatClientRequestBody, formatSpans, formatSummary, formatThumbnailCache, dbCallsPerRequest, formatPerfMs, routeLabel } from './format'
import { usePerformanceDiagnostics } from './usePerformanceDiagnostics'

const diagnostics = usePerformanceDiagnostics()
const { copyText, result: copied, clear } = useCopyFeedback()
const statusText = diagnostics.statusText
const loadFailed = computed(() => !diagnostics.data.value && diagnostics.isError.value)
watch(statusText, clear)
const refreshBusy = computed(() => diagnostics.isRefreshPending.value || diagnostics.isResetPending.value)
const resetBusy = computed(() => diagnostics.isResetPending.value)

const summaryText = computed(() => {
  const snap = diagnostics.data.value
  return snap ? formatSummary(snap) : t('performance.loading')
})

const routes = computed(() => diagnostics.data.value?.routes ?? [])
const previewCount = 5
const expanded = ref(false)
const visibleRoutes = computed(() => expanded.value ? routes.value : routes.value.slice(0, previewCount))
watch(routes, (rows) => {
  if (rows.length <= previewCount) expanded.value = false
})
// The narrow layout repeats the same translated column labels under each route.
const columns = computed(() => [
  t('performance.col.calls'), t('performance.col.avg'), t('performance.col.p95'),
  t('performance.col.max'), t('performance.col.db'), t('performance.col.dbPerCall'),
])

function measurements(row: (typeof routes.value)[number]): string[] {
  return [
    String(row.count || 0), formatPerfMs(row.avg_ms), formatPerfMs(row.p95_ms), formatPerfMs(row.max_ms),
    row.measured_db_share_percent == null ? '—' : String(row.measured_db_share_percent) + '%',
    formatPerfMs(dbCallsPerRequest(row)),
  ]
}

const spansText = computed(() => (diagnostics.data.value ? formatSpans(diagnostics.data.value.spans) : ''))

const thumbsText = computed(() =>
  diagnostics.data.value ? formatThumbnailCache(diagnostics.data.value.counters) : '',
)

const clientText = computed(() => {
  if (!diagnostics.data.value) return t('performance.loading')
  return formatClientRequestBody(diagnostics.clientSnapshot.value)
})

async function onRefresh(): Promise<void> {
  clear()
  await diagnostics.refresh()
}

async function onReset(): Promise<void> {
  clear()
  await diagnostics.resetMeasurements()
}

async function onCopy(): Promise<void> {
  if (!diagnostics.data.value || refreshBusy.value) return
  await copyText('report', formatPerformanceReport(diagnostics.data.value, diagnostics.clientSnapshot.value))
}
</script>

<template>
  <div class="prks-perf-actions">
    <PrksButton
      id="prks-perf-refresh-btn"
      icon="refresh-cw"
      :compact-label="loadFailed ? t('common.action.retry') : t('common.action.refresh')"
      :disabled="diagnostics.isFetching.value"
      :busy="refreshBusy"
      :busy-label="refreshBusy && !resetBusy ? t('performance.refreshing') : undefined"
      @click="onRefresh"
    />
    <PrksButton id="prks-perf-copy-btn" icon="copy" :disabled="!diagnostics.data.value || refreshBusy" @click="onCopy">{{ t('performance.copy') }}</PrksButton>
    <PrksButton id="prks-perf-reset-btn" :disabled="diagnostics.isFetching.value || loadFailed" :busy="resetBusy" :busy-label="t('performance.resetting')" @click="onReset">
      {{ t('performance.reset') }}
    </PrksButton>
  </div>
  <PrksStatusText id="prks-perf-status">
    <template v-if="copied">{{ copied.ok ? t('performance.copied') : t('performance.copyFailed') }}</template>
    <template v-else>{{ statusText() }}</template>
  </PrksStatusText>
  <template v-if="!loadFailed">
    <p id="prks-perf-summary" class="prks-settings-hint" aria-live="polite">{{ summaryText }}</p>
    <div class="prks-perf-table-wrap">
      <table id="prks-perf-routes" class="prks-perf-table" role="table">
        <caption class="prks-sr-only">{{ t('performance.routes') }}</caption>
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader">{{ t('performance.col.route') }}</th>
            <th v-for="(label, index) in columns" :key="index" scope="col" role="columnheader">{{ label }}</th>
          </tr>
        </thead>
        <tbody id="prks-perf-routes-body" role="rowgroup">
          <tr v-if="!routes.length && diagnostics.data.value" role="row">
            <td colspan="7" role="cell">{{ t('performance.noRequests') }}</td>
          </tr>
          <tr v-for="row in visibleRoutes" :key="routeLabel(row)" role="row">
            <th scope="row" role="rowheader">{{ routeLabel(row) }}</th>
            <td v-for="(value, index) in measurements(row)" :key="index" role="cell">
              <span class="prks-perf-label" aria-hidden="true">{{ columns[index] }}</span>
              {{ value }}
            </td>
          </tr>
        </tbody>
      </table>
      <PrksButton v-if="routes.length > previewCount" id="prks-perf-more" variant="ghost"
        :icon="expanded ? 'chevron-up' : 'chevron-down'" :aria-expanded="expanded"
        aria-controls="prks-perf-routes-body" @click="expanded = !expanded">
        {{ expanded ? t('performance.fewer') : t('performance.showAll', { total: routes.length }) }}
      </PrksButton>
    </div>
    <p id="prks-perf-spans" class="prks-settings-hint">{{ spansText }}</p>
    <p id="prks-perf-thumbs" class="prks-settings-hint">{{ thumbsText }}</p>
    <div id="prks-perf-client" class="prks-perf-client">
      <PrksSectionHeader>{{ t('performance.clientTitle') }}</PrksSectionHeader>
      <p id="prks-perf-client-body" class="prks-settings-hint">{{ clientText }}</p>
    </div>
  </template>
</template>
