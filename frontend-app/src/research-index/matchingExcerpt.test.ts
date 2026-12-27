import '../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { matchRange } from './matchingExcerpt'

describe('matching passage', () => {
  it.each([
    ['Čulno iskustvo', 'culno', 'Čulno'],
    ['Æsir i čulno iskustvo', 'culno', 'čulno'],
    ['œuvre parfaite x̌ été', 'ete', 'été'],
    ['Große Straße', 'strasse', 'Straße'],
    ['Свест и језик', 'језик', 'језик'],
    ['Plain English text', 'english', 'English'],
  ])('marks the written letters in %s for %s', (text, query, hit) => {
    const range = matchRange(text, query)!
    expect(text.slice(range.start, range.end)).toBe(hit)
  })
})
