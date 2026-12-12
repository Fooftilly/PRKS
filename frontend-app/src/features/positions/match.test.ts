import '../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import {
  filterPositionIndexItems,
  matchPositionIndexItem,
  positionDescriptionExcerpt,
} from './match'
import type { PositionIndexItem } from './types'

function row(partial: Partial<PositionIndexItem> & { id: string }): PositionIndexItem {
  return { name: 'Position', description: '', ...partial }
}

describe('Position index match', () => {
  it.each(['a\u0085\u0085'.repeat(220), 'ß ' + 'word\u001c'.repeat(250), 'Straße\u0085'.repeat(80)])(
    'keeps a late match visible after folding and collapsing separators (case %#)',
    (prefix) => {
      const description = prefix + 'needle ' + 'tail '.repeat(100)
      const position = row({ id: 'P1', description })
      expect(filterPositionIndexItems([position], 'needle')).toEqual([position])
      expect(positionDescriptionExcerpt(description, 'needle')).toContain('needle')
    },
  )

  it('preserves significant U+FEFF in position text and queries', () => {
    const description = 'old '.repeat(60) + 'a\uFEFFb'
    const position = row({ id: 'P1', description })
    expect(filterPositionIndexItems([position], '\uFEFFb')).toEqual([position])
    expect(filterPositionIndexItems([position], '\uFEFFPosition')).toEqual([])
    expect(positionDescriptionExcerpt(description, 'a\uFEFFb')).toContain('a\uFEFFb')
  })

  it('matches name or description locally and clips long excerpts', () => {
    const items = [
      row({ id: 'P1', name: 'Alpha', description: 'offline Position detail assertions' }),
      row({ id: 'P2', name: 'Beta', description: 'other' }),
    ]
    expect(matchPositionIndexItem(items[0]!, 'standard')).toBe(false)
    expect(filterPositionIndexItems(items, 'alpha')).toEqual([items[0]])
    expect(filterPositionIndexItems(items, 'detail assertions')).toEqual([items[0]])
    expect(filterPositionIndexItems(items, '  ')).toEqual(items)
    const long = `${'word '.repeat(40)}tail`
    const clip = positionDescriptionExcerpt(long)
    const body = 'Straße '.repeat(50) + 'Fußweg ' + 'extra '.repeat(50)
    const context = positionDescriptionExcerpt(body, 'FUSSWEG')
    expect(context).toContain('Fußweg')
    expect(context.length).toBeLessThanOrEqual(162)
    expect(positionDescriptionExcerpt(long, 'unrelated')).toBe(clip)
    expect(clip.endsWith('…')).toBe(true)
    expect(clip.length).toBeLessThan(long.length)
  })
})
