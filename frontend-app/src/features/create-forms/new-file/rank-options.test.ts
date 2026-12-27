import '../../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { rankOptions, rankWithSimilar } from './rank-options'

const ordered = (names: string[], query: string) =>
  rankOptions(names, query, name => name)

describe('rankOptions', () => {
  it('puts a whole name in another word order before a part of a longer name', () => {
    expect(ordered(['Anabel Smith', 'Smith, Anabel', 'Ana Smith'], 'Smith, Ana'))
      .toEqual(['Ana Smith', 'Smith, Anabel', 'Anabel Smith'])
  })

  it('puts the accents typed first in another word order too', () => {
    expect(ordered(['Ana Čolić', 'Ana Colic'], 'Colic Ana')).toEqual(['Ana Colic', 'Ana Čolić'])
    expect(ordered(['Ana Colic', 'Ana Čolić'], 'Čolić, Ana')).toEqual(['Ana Čolić', 'Ana Colic'])
  })

  it('marks a reordered name as similar only when its accents differ', () => {
    const names = ['Ana Čolić', 'Ana Colic', 'Anamarija Colic']
    expect(rankWithSimilar(names, names, 'Colic Ana', name => name)).toEqual([
      { item: 'Ana Colic', similar: false },
      { item: 'Ana Čolić', similar: true },
      { item: 'Anamarija Colic', similar: false },
    ])
  })
})
