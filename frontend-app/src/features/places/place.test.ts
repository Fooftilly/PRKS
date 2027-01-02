import { describe, expect, it } from 'vitest'
import { clock, parsePlace, placeFragment, placeLabel, placeMarkup } from './place'

describe('a place in a source', () => {
  it.each([
    ['page=214', { kind: 'page', page: 214 }, 'page=214', 'page 214'],
    ['page=2&region=RG-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A', { kind: 'page', page: 2, region: 'RG-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A' }, 'page=2&region=RG-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A', 'region on page 2'],
    ['file=AS-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A', { kind: 'file', file: 'AS-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A' }, 'file=AS-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A', 'a further file'],
    ['tour=PT-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A', { kind: 'tour', tour: 'PT-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A' }, 'tour=PT-0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A0A', 'a tour'],
    ['t=754', { kind: 'time', from: 754 }, 't=754', '12:34'],
    ['t=12:34', { kind: 'time', from: 754 }, 't=754', '12:34'],
    ['t=1:02:03.5', { kind: 'time', from: 3723.5 }, 't=3723.5', '1:02:03'],
    ['t=1120,21:05', { kind: 'time', from: 1120, to: 1265 }, 't=1120,1265', '18:40–21:05'],
    ['t=0', { kind: 'time', from: 0 }, 't=0', '0:00'],
  ])('reads %s', (text, place, written, label) => {
    const read = parsePlace(text)!
    expect(read).toEqual(place)
    expect([placeFragment(read), placeLabel(read)]).toEqual([written, label])
  })

  it.each(['', 'page=0', 'page=-1', 'page=1234567', 'page=x', 't=', 't=1:75', 't=1:2:3:4', 't=9,9', 't=9,x', 't=-3', 'xywh=1,2,3,4', 't=1&page=2', 'page=2&region=RG-1', 'file=AS-1', 'file=../x', 'tour=PT-1'])('reads no place in "%s"', (text) => {
    expect(parsePlace(text)).toBeNull()
  })

  it('has the printed page number, and hours only when there are some', () => {
    expect(placeLabel({ kind: 'page', page: 12 }, 'xii')).toBe('page xii')
    expect(placeLabel({ kind: 'page', page: 2, region: 'RG-1' }, '', 4)).toBe('page 2, region 4')
    expect([clock(59.9), clock(60), clock(3600)]).toEqual(['0:59', '1:00', '1:00:00'])
  })

  it('is written so that the label cannot end the link', () => {
    expect(placeMarkup('W-1', { kind: 'page', page: 2 }, 'A [new]\nbook, page 2')).toBe('[[work:W-1#page=2|A (new) book, page 2]]')
  })
})
