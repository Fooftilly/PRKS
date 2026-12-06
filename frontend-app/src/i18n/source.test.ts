import { afterEach, describe, expect, it, vi } from 'vitest'
import { t, withSourceFallback } from './index'
import { sourceMessage } from './source'

afterEach(() => {
  vi.restoreAllMocks()
})

function cachedRuntimeLacks(prefix: string): void {
  const runtime = window.prksI18n!
  const real = runtime.t.bind(runtime)
  vi.spyOn(runtime, 't').mockImplementation((key, params) => (key.startsWith(prefix) ? key : real(key, params)))
}

describe('sourceMessage', () => {
  const tree = { group: { greeting: 'Hello, {{name}}', files_one: '{{count}} file', files_other: '{{count}} files' } }

  it('interpolates parameters and chooses the English plural form', () => {
    expect(sourceMessage(tree, 'group.greeting', { name: 'Ada' })).toBe('Hello, Ada')
    expect(sourceMessage(tree, 'group.files', { count: 1 })).toBe('1 file')
    expect(sourceMessage(tree, 'group.files', { count: 1200 })).toBe('1,200 files')
    expect(sourceMessage(tree, 'group.missing', undefined)).toBeNull()
  })
})

describe('t with a cached older runtime', () => {
  it('shows the bundled English message for any surface the runtime lacks', () => {
    cachedRuntimeLacks('tags.')
    expect(t('tags.deleteConfirm.title', { name: 'North' })).toContain('North')
    expect(t('tags.deleteConfirm.title', { name: 'South' })).toContain('South')
    expect(t('tags.deleteConfirm.title', { name: 'South' })).not.toContain('tags.')
  })

  it('keeps the Saved View delete explanation', () => {
    cachedRuntimeLacks('savedViews.')
    expect(t('savedViews.deleteConfirm.message')).toBe('Deleting this Saved View will not delete any files.')
    expect(t('savedViews.deleteView')).not.toBe('savedViews.deleteView')
  })

  it('keeps the runtime message when it has one', () => {
    vi.spyOn(window.prksI18n!, 't').mockImplementation(() => 'Translated')
    expect(t('common.requestFailed')).toBe('Translated')
  })

  it('serves a single surface to a classic bundle', () => {
    cachedRuntimeLacks('demo.')
    const own = withSourceFallback('demo', { plain: 'Plain' }) as unknown as (key: string) => string
    expect(own('demo.plain')).toBe('Plain')
  })
})
