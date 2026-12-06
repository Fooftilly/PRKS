import type { PerformanceSnapshot, PerformanceSpanStat } from '../../api/performance-diagnostics'
import { formatters, t, type PlainMessageKey } from '../../i18n'
import { clientRequestMaxReads, type ClientRequestSnapshot } from './client-snapshot'

const SPAN_LABELS: ReadonlyArray<readonly [string, PlainMessageKey]> = [
  ['processing_scan', 'performance.span.processingScan'],
  ['pdf_text_search', 'performance.span.pdfTextSearch'],
  ['thumbnail_render', 'performance.span.thumbnailRender'],
  ['json_encode', 'performance.span.jsonEncode'],
  ['gzip', 'performance.span.gzip'],
  ['portrait_fetch', 'performance.span.portraitFetch'],
  ['text_index_reconcile', 'performance.span.textIndexReconcile'],
  ['text_index_load_state', 'performance.span.textIndexLoadState'],
  ['text_index_source_scan', 'performance.span.textIndexSourceScan'],
  ['text_index_extract', 'performance.span.textIndexExtract'],
  ['text_index_write', 'performance.span.textIndexWrite'],
  ['text_index_fts_verify', 'performance.span.textIndexFtsVerify'],
  ['backup_create', 'performance.span.backupCreate'],
  ['restore_commit', 'performance.span.restoreCommit'],
  ['pdf_linearize', 'performance.span.pdfLinearize'],
]

/** The report duration: English, plain digits, like the rest of the copied report. */
function reportSeconds(value: number | null | undefined): string {
  const seconds = Math.max(0, Math.floor(Number(value) || 0))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return m ? `${h}h ${m}m` : `${h}h`
}

export function formatPerfSeconds(value: number | null | undefined): string {
  const seconds = Math.max(0, Math.floor(Number(value) || 0))
  if (seconds < 60) return t('performance.seconds', { n: seconds })
  if (seconds < 3600) return t('performance.minutes', { n: Math.floor(seconds / 60) })
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return m ? t('performance.hoursMinutes', { h, m }) : t('performance.hours', { h })
}

/** A timing in the copied report: English, plain digits. */
function reportMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const n = Number(value)
  if (n >= 10) return String(Math.round(n))
  return n.toFixed(1)
}

export function formatPerfMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const n = Number(value)
  const digits = n >= 10 ? 0 : 1
  return formatters().number(n, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function routeLabel(row: { method: string; route: string }): string {
  return String(row.method || '') + ' ' + String(row.route || '')
}

export function dbCallsPerRequest(row: {
  count: number
  db_calls: number
  db_calls_avg: number | null
}): number {
  if (row.db_calls_avg != null) return row.db_calls_avg
  return row.count ? Number(row.db_calls || 0) / row.count : 0
}

export function formatSummary(snap: PerformanceSnapshot): string {
  const total = snap.requests?.total || 0
  const slow = snap.requests?.slow || 0
  return t('performance.summary', {
    window: formatPerfSeconds(snap.measured_for_seconds),
    total,
    threshold: formatPerfMs(snap.slow_threshold_ms),
    slow,
  })
}

export function formatSpans(spans: PerformanceSnapshot['spans'] | undefined): string {
  const parts: string[] = []
  for (const [key, label] of SPAN_LABELS) {
    const span: PerformanceSpanStat | undefined = spans?.[key]
    if (!span || !span.count) continue
    parts.push(t('performance.spanAvg', { label: t(label), ms: formatPerfMs(span.avg_ms) }))
  }
  return parts.length ? t('performance.subsystems', { parts: parts.join('. ') }) : ''
}

export function formatThumbnailCache(counters: PerformanceSnapshot['counters'] | undefined): string {
  const hits = Number(counters?.thumbnail_cache_hits || 0)
  const misses = Number(counters?.thumbnail_cache_misses || 0)
  const total = hits + misses
  if (!total) return t('performance.thumbsNone')
  const rate = Math.round((1000 * hits) / total) / 10
  return t('performance.thumbs', { hits, misses, rate })
}

export function formatClientRequestBody(
  client: ClientRequestSnapshot | null,
  maxReads = clientRequestMaxReads(),
): string {
  if (!client) return t('performance.clientNone')
  const counts = client.counts
  const current = client.current
  const peaks = client.peaks
  const waits = client.waits
  const queuedReads = current.queuedForegroundReads + current.queuedBackgroundReads
  return t('performance.client', {
    started: counts.started,
    deduped: counts.dedupeJoins,
    cached: counts.burstCacheHits,
    retries: counts.retries,
    aborted: counts.aborted,
    reads: current.activeReads,
    maxReads,
    mutations: current.activeMutation,
    queuedReads,
    queuedMutations: current.queuedMutations,
    peak: peaks.queuedMutations,
    wait: formatPerfMs(waits.readAverageMs),
  })
}

export function formatClientRequestReport(
  client: ClientRequestSnapshot | null,
  maxReads = clientRequestMaxReads(),
): string {
  if (!client) return ''
  const counts = client.counts
  const current = client.current
  const avoided = counts.dedupeJoins + counts.burstCacheHits
  const queuedReads = current.queuedForegroundReads + current.queuedBackgroundReads
  return [
    'Client request coordinator',
    'Client requests: ' + String(counts.started),
    'Network requests avoided: ' +
      String(avoided) +
      ' (deduped ' +
      String(counts.dedupeJoins) +
      ', cache ' +
      String(counts.burstCacheHits) +
      ')',
    'Retries: ' + String(counts.retries),
    'Aborted obsolete reads: ' + String(counts.aborted),
    'Now: reads ' +
      String(current.activeReads) +
      '/' +
      String(maxReads) +
      ', mutations ' +
      String(current.activeMutation) +
      '/1, queued reads ' +
      String(queuedReads) +
      ', queued mutations ' +
      String(current.queuedMutations),
    'Peak mutation queue: ' + String(client.peaks.queuedMutations),
    'Average read queue wait: ' + reportMs(client.waits.readAverageMs) + ' ms',
  ].join('\n')
}

export function formatPerformanceReport(
  snap: PerformanceSnapshot | null | undefined,
  client: ClientRequestSnapshot | null,
): string {
  // i18n-exempt: the copied report goes into bug reports and stays English
  if (!snap) return 'PRKS performance report\nNo data.'
  const lines = [
    'PRKS performance report',
    'Measurement window: ' + reportSeconds(snap.measured_for_seconds),
    'Slow threshold: ' + reportMs(snap.slow_threshold_ms) + 'ms',
    'Requests: ' + String(snap.requests?.total || 0),
    'Slow: ' + String(snap.requests?.slow || 0),
    '',
  ]
  for (const row of snap.routes) {
    lines.push(
      routeLabel(row) +
        ' calls=' +
        String(row.count || 0) +
        ' avg=' +
        reportMs(row.avg_ms) +
        'ms' +
        ' p95=' +
        reportMs(row.p95_ms) +
        'ms' +
        ' max=' +
        reportMs(row.max_ms) +
        'ms' +
        ' db_avg=' +
        reportMs(row.avg_db_ms) +
        'ms' +
        ' db_share=' +
        (row.measured_db_share_percent == null ? '—' : String(row.measured_db_share_percent) + '%') +
        ' db_calls=' +
        reportMs(dbCallsPerRequest(row)) +
        '/call',
    )
  }
  const spanNames = Object.keys(snap.spans || {})
  if (spanNames.length) {
    lines.push('')
    for (const name of spanNames) {
      const span = snap.spans[name]
      if (!span) continue
      lines.push(
        name +
          ' count=' +
          String(span.count || 0) +
          ' avg=' +
          reportMs(span.avg_ms) +
          'ms' +
          ' p95=' +
          reportMs(span.p95_ms) +
          'ms',
      )
    }
  }
  const hits = Number(snap.counters?.thumbnail_cache_hits || 0)
  const misses = Number(snap.counters?.thumbnail_cache_misses || 0)
  const total = hits + misses
  const rate = total ? Math.round((1000 * hits) / total) / 10 : null
  lines.push('')
  lines.push(
    'Thumbnail cache: ' + hits + ' hits / ' + misses + ' misses' + (rate == null ? '' : ' — ' + rate + '% hit rate'),
  )
  const clientText = formatClientRequestReport(client)
  if (clientText) {
    lines.push('')
    lines.push(clientText)
  }
  return lines.join('\n')
}
