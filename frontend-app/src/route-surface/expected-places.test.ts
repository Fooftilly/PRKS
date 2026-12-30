import { afterEach, expect, it, vi } from 'vitest'
import { ExpectedPlaces } from './expected-places'

afterEach(() => { vi.useRealTimers() })
const place = (ownerId: string, at = 0) => ({ ownerId, at })

it('gives a place once, to the file it names', () => {
  const places = new ExpectedPlaces<{ ownerId: string, at: number }>()
  places.followed(place('W-1'))
  expect(places.take('W-2', 'tab-1')).toBeNull()
  expect(places.take('W-1', 'tab-1')).toEqual(place('W-1'))
  expect(places.take('W-1', 'tab-1')).toBeNull()
})

it('keeps the place of a background tab until the user goes there', () => {
  vi.useFakeTimers()
  const places = new ExpectedPlaces<{ ownerId: string, at: number }>()
  places.followed(place('W-1', 1), 'tab-1', true)
  places.followed(place('W-1', 2), 'tab-2', true)
  vi.advanceTimersByTime(600_000)
  expect(places.take('W-1', 'tab-2')?.at).toBe(2)
  expect(places.take('W-1', 'tab-1')?.at).toBe(1)
})

it('drops a place when the next link has none, and when its page did not open', () => {
  vi.useFakeTimers()
  const places = new ExpectedPlaces<{ ownerId: string, at: number }>()
  places.followed(place('W-1'))
  places.followed(null)
  expect(places.take('W-1', 'tab-1')).toBeNull()
  places.followed(place('W-1'))
  vi.advanceTimersByTime(61_000)
  expect(places.take('W-1', 'tab-1')).toBeNull()
})

it('keeps the place of one pane while a link is followed in the other', () => {
  const places = new ExpectedPlaces<{ ownerId: string, at: number }>()
  places.followed(place('W-1'), 'main')
  places.followed(null, 'secondary')
  expect(places.take('W-1', 'main')).toEqual(place('W-1'))
  places.followed(place('W-1'), 'main')
  places.followed(null, 'main')
  expect(places.take('W-1', 'main')).toBeNull()
})
