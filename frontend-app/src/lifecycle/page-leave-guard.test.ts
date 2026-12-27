import { describe, expect, it } from 'vitest'
import { createPageLeaveGuard } from './page-leave-guard'

function fakeWindow() {
  const listeners = new Set<EventListener>()
  return {
    listeners,
    addEventListener: (type: string, fn: EventListener) => { if (type === 'beforeunload') listeners.add(fn) },
    removeEventListener: (type: string, fn: EventListener) => { if (type === 'beforeunload') listeners.delete(fn) },
    unload() {
      const event = new Event('beforeunload', { cancelable: true })
      for (const fn of [...listeners]) fn(event)
      return event.defaultPrevented
    },
  }
}

describe('page leave guard', () => {
  it('listens only while a hold remains', () => {
    const win = fakeWindow()
    const guard = createPageLeaveGuard(win as unknown as Window)
    expect(win.listeners.size).toBe(0)
    guard.hold('a', () => true)
    guard.hold('b', () => true)
    expect(win.listeners.size).toBe(1)
    guard.release('a')
    expect(win.listeners.size).toBe(1)
    guard.sync('b', false, () => true)
    expect(win.listeners.size).toBe(0)
  })

  it('warns while a held draft is still dirty', () => {
    const win = fakeWindow()
    const guard = createPageLeaveGuard(win as unknown as Window)
    guard.sync('a', true, () => true)
    expect(win.unload()).toBe(true)
    expect(guard.held()).toEqual(['a'])
  })

  it('does not warn for a hold whose draft is clean or whose owner is gone, and warns once it is changed again', () => {
    const win = fakeWindow()
    const guard = createPageLeaveGuard(win as unknown as Window)
    let dirty = true
    guard.hold('a', () => dirty)
    guard.hold('b', () => { throw new Error('owner gone') })
    dirty = false
    expect(win.unload()).toBe(false)
    dirty = true
    expect(win.unload()).toBe(true)
  })

  it('releases every hold of one tab', () => {
    const win = fakeWindow()
    const guard = createPageLeaveGuard(win as unknown as Window)
    guard.hold('work-metadata:tab-a', () => true)
    guard.hold('person-profile:tab-a', () => true)
    guard.hold('person-profile:tab-ab', () => true)
    guard.releaseTab('tab-a')
    expect(guard.held()).toEqual(['person-profile:tab-ab'])
    expect(win.listeners.size).toBe(1)
  })
})
