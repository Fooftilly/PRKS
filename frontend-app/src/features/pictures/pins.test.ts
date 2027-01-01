import { describe, expect, it } from 'vitest'
import { parts, pinAt, pinsOf } from './pins'

/** 1000 by 1000 pixels. */
const matrix = { a: 1000, b: 0, c: 0, d: 1000, e: 0, f: 0 }
const point = (number: number, x: number, y: number) => ({ id: `R${number}`, number, shape: 'point' as const, points: [x / 1000, y / 1000] })

describe('the pins of a map', () => {
  it('gives a click to the pin that lies on top', () => {
    const pins = pinsOf(matrix, [point(10, 300, 300), point(11, 300, 300), point(12, 300, 300), point(13, 330, 300)], '')
    expect(pins.map(({ label }) => label)).toEqual(['10 · 11 · 12', '13'])
    expect(pinAt(pins, '', { x: 330, y: 280 })?.label).toBe('13')
  })

  it('shows one pin for two that would face each other, and parts them with room only', () => {
    const facing = [point(1, 300, 20), point(2, 300, 62)]
    const [pin, ...others] = pinsOf(matrix, facing, '')
    expect([pin!.label, others]).toEqual(['1 · 2', []])
    expect([parts(matrix, pin!, 1), parts(matrix, pin!, 2)]).toEqual([false, true])
    expect(pinsOf(matrix, [point(1, 300, 20), point(2, 300, 100)], '')).toHaveLength(2)
    expect(pinsOf(matrix, [point(1, 300, 120), point(2, 300, 162)], '')).toHaveLength(2)
  })

  it('hangs a pin under a point that has no room above', () => {
    const [top, other] = pinsOf(matrix, [point(1, 300, 0), point(2, 600, 300)], '')
    expect([top!.down, other!.down]).toEqual([true, false])
    expect([pinAt([top!], '', { x: 300, y: 21 }), pinAt([other!], '', { x: 600, y: 321 })]).toEqual([top, null])
  })
})
