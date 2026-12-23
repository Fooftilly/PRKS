<script setup lang="ts">
import { useCopyFeedback } from '../copy-feedback'
import { t } from '../../i18n'
import { computed, watch } from 'vue'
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
  <template v-if="!loadFailed">
    <p id="prks-perf-summary" class="prks-settings-hint" aria-live="polite">{{ summaryText }}</p>
    <div class="prks-perf-table-wrap">
      <table id="prks-perf-routes" class="prks-perf-table">
        <caption class="prks-sr-only">{{ t('performance.routes') }}</caption>
        <thead>
          <tr>
            <th scope="col">{{ t('performance.col.route') }}</th>
            <th scope="col">{{ t('performance.col.calls') }}</th>
            <th scope="col">{{ t('performance.col.avg') }}</th>
            <th scope="col">{{ t('performance.col.p95') }}</th>
            <th scope="col">{{ t('performance.col.max') }}</th>
            <th scope="col">{{ t('performance.col.db') }}</th>
            <th scope="col">{{ t('performance.col.dbPerCall') }}</th>
          </tr>
        </thead>
        <tbody id="prks-perf-routes-body">
          <tr v-if="!routes.length">
            <td colspan="7">{{ t('performance.noRequests') }}</td>
          </tr>
          <tr v-for="row in routes" :key="routeLabel(row)">
            <td>{{ routeLabel(row) }}</td>
            <td>{{ row.count || 0 }}</td>
            <td>{{ formatPerfMs(row.avg_ms) }}</td>
            <td>{{ formatPerfMs(row.p95_ms) }}</td>
            <td>{{ formatPerfMs(row.max_ms) }}</td>
            <td>{{ row.measured_db_share_percent == null ? '—' : String(row.measured_db_share_percent) + '%' }}</td>
            <td>{{ formatPerfMs(dbCallsPerRequest(row)) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p id="prks-perf-spans" class="prks-settings-hint">{{ spansText }}</p>
    <p id="prks-perf-thumbs" class="prks-settings-hint">{{ thumbsText }}</p>
    <div id="prks-perf-client" class="prks-perf-client">
      <PrksSectionHeader>{{ t('performance.clientTitle') }}</PrksSectionHeader>
      <p id="prks-perf-client-body" class="prks-settings-hint">{{ clientText }}</p>
    </div>
  </template>
  <div class="prks-backup-restore-row">
    <PrksButton
      id="prks-perf-refresh-btn"
      icon="refresh-cw"
      :compact-label="t('common.action.refresh')"
      :busy="refreshBusy"
      :busy-label="refreshBusy && !resetBusy ? t('performance.refreshing') : undefined"
      @click="onRefresh"
    />
    <PrksButton id="prks-perf-reset-btn" :busy="resetBusy" :busy-label="t('performance.resetting')" @click="onReset">
      {{ t('performance.reset') }}
    </PrksButton>
    <PrksButton id="prks-perf-copy-btn" icon="copy" :disabled="!diagnostics.data.value || refreshBusy" @click="onCopy">{{ t('performance.copy') }}</PrksButton>
  </div>
  <PrksStatusText id="prks-perf-status">
    <template v-if="copied">{{ copied.ok ? t('performance.copied') : t('performance.copyFailed') }}</template>
    <template v-else>{{ statusText() }}</template>
  </PrksStatusText>
</template>
