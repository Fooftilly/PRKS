import { afterEach, describe, expect, it, vi } from 'vitest'
import { withSourceFallback } from './source'

const english = { greeting: 'Hello, {{name}}', plain: 'Plain' }

afterEach(() => {
  vi.restoreAllMocks()
})

describe('withSourceFallback', () => {
  it('uses the bundled English message when the runtime answers the key', () => {
    vi.spyOn(window.prksI18n!, 't').mockImplementation((key) => key)
    const t = withSourceFallback('group', english) as unknown as (key: string, params?: Record<string, string>) => string
    expect(t('group.greeting', { name: 'Ada' })).toBe('Hello, Ada')
    expect(t('group.plain')).toBe('Plain')
    expect(t('group.missing')).toBe('group.missing')
  })

  it('uses the runtime message when it has one', () => {
    vi.spyOn(window.prksI18n!, 't').mockImplementation(() => 'Translated')
    const t = withSourceFallback('group', english) as unknown as (key: string) => string
    expect(t('group.plain')).toBe('Translated')
  })
})
