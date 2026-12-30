import { describe, expect, it } from 'vitest'
import { barsOf } from './shape'
import { loudestPart, quietParts, shapeText } from './shape-text'

describe('the sound shape', () => {
  it('counts the loudest part as full, and keeps silence at zero', () => {
    expect(barsOf([1, 1 / 16, 0])).toEqual([255, 128, 0])
    expect(barsOf([0, 0])).toEqual([0, 0])
  })

  const bars = Array.from({ length: 100 }, (_, index) => (index < 10 ? 5 : index >= 40 && index < 45 ? 250 : index >= 90 ? 0 : 120))

  it('says in words where it is loud and where it is quiet', () => {
    expect(loudestPart(bars, 1000)).toEqual({ from: 400, to: 450 })
    expect(quietParts(bars, 1000)).toEqual([{ from: 0, to: 100 }, { from: 900, to: 1000 }])
    expect(shapeText(bars, 1000)).toBe('The loudest part is 6:40 to 7:30. Quiet parts: 0:00 to 1:40 and 15:00 to 16:40.')
  })

  it('leaves out short pauses, and tells a silent recording', () => {
    expect(quietParts([200, 3, 200, 200], 8)).toEqual([])
    expect(shapeText([200, 3, 200, 200], 8)).toContain('no long quiet parts')
    expect(shapeText([0, 0], 100)).toBe('The recording is silent.')
  })
})
