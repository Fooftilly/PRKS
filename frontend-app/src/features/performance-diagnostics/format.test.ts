import { afterEach, describe, expect, it } from 'vitest'
import type { ClientRequestSnapshot } from './client-snapshot'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { formatClientRequestBody, formatClientRequestReport, formatPerfMs } from './format'

const client: ClientRequestSnapshot = {
  counts: {
    started: 1,
    dedupeJoins: 0,
    burstCacheHits: 0,
    retries: 0,
    aborted: 0,
  },
  current: {
    activeReads: 2,
    activeMutation: 0,
    queuedForegroundReads: 0,
    queuedBackgroundReads: 0,
    queuedMutations: 0,
  },
  peaks: { queuedMutations: 0 },
  waits: { readAverageMs: null },
}

afterEach(() => {
  delete window.PRKS_REQUEST_MAX_READS
})

describe('formatClientRequestReport', () => {
  it('uses the configured read limit in the copied report', () => {
    window.PRKS_REQUEST_MAX_READS = 8
    expect(formatClientRequestBody(client)).toContain('Reads 2/8')
    expect(formatClientRequestReport(client)).toContain('reads 2/8')
    expect(formatClientRequestReport(client)).not.toContain('/4')
  })

  it('falls back to 4 when no limit is configured', () => {
    expect(formatClientRequestReport(client)).toContain('reads 2/4')
    expect(formatClientRequestBody(client)).toContain('Reads 2/4')
  })
})

describe('timings', () => {
  it('shows on-screen timings in the regional number format and keeps the copied report in plain digits', () => {
    const original = window.prksI18n
    const runtime = createI18nRuntime({
      catalogs: { en: bundledCatalogs().en! },
      locales: [{ code: 'en', nativeName: 'English', dir: 'ltr' }],
      storage: null,
      languages: () => ['de-DE'],
    })
    window.prksI18n = runtime
    try {
      const waited = { ...client, waits: { readAverageMs: 2.5 } }
      expect(formatPerfMs(2.5)).toBe('2,5')
      expect(formatPerfMs(1234.4)).toBe('1.234')
      expect(formatClientRequestBody(waited, 6)).toContain('2,5')
      expect(formatClientRequestReport(waited, 6)).toContain('Average read queue wait: 2.5 ms')
    } finally {
      window.prksI18n = original
    }
  })
})
