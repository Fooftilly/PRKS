import { describe, expect, it } from 'vitest'
import { joinFacts, mainDirection } from './bidi'

describe('text from right to left', () => {
  it('keeps the order of facts and changes nothing for other letters', () => {
    expect(joinFacts(['Author: ابن خلدون', '1377'])).toBe('\u2068Author: ابن خلدون\u2069 · 1377')
    expect(joinFacts(['Ђура Ђаковић', '', null, 1921, ' '])).toBe('Ђура Ђаковић · 1921')
    expect(joinFacts(['Πλάτων', 'שיר'], ', ')).toBe('Πλάτων, \u2068שיר\u2069')
  })

  it('takes the direction of most letters', () => {
    expect(mainDirection('')).toBe('ltr')
    expect(mainDirection('1377 – 1406')).toBe('ltr')
    expect(mainDirection('مقدمة ابن خلدون (ed.)')).toBe('rtl')
    expect(mainDirection('Page ٢٠٢٥')).toBe('ltr')
    expect(mainDirection('A long English note that names مقدمة once')).toBe('ltr')
  })
})
