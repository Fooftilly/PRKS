import { describe, expect, it } from 'vitest'
import { layoutCards } from './comment-layout'

const card = (id: string, top: number, height = 40) => ({ id, top, height })

describe('the comments beside the pages', () => {
  it('stand beside their text when there is room', () => {
    expect(layoutCards([card('a', 0), card('b', 100)], '')).toEqual([0, 100])
  })

  it('move down when they would cover each other', () => {
    expect(layoutCards([card('a', 0), card('b', 10), card('c', 20), card('d', 400)], '')).toEqual([0, 48, 96, 400])
  })

  it('make room for the one in focus on both sides', () => {
    expect(layoutCards([card('a', 0), card('b', 10), card('c', 20), card('d', 30)], 'c')).toEqual([-76, -28, 20, 68])
    expect(layoutCards([card('a', 0), card('b', 200), card('c', 210)], 'c')).toEqual([0, 162, 210])
  })

  it('do not follow a focus that is not here', () => {
    expect(layoutCards([card('a', 5)], 'gone')).toEqual([5])
    expect(layoutCards([], 'a')).toEqual([])
  })
})
