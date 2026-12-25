import { afterEach, expect, it } from 'vitest'
import { createNewFileState } from './state'

afterEach(() => {
  document.body.innerHTML = ''
})

it('keeps the pending creates of one opening away from the next', () => {
  document.body.innerHTML = '<div id="work-modal" data-prks-open-generation="1"></div>'
  const modal = document.getElementById('work-modal')!
  const state = createNewFileState()
  const never = () => new Promise<boolean>(() => {})
  state.setPersonPending('1', never())
  void state.trackQuickCreate(never())
  expect(state.pendingPerson('1')).not.toBeNull()
  expect(state.pendingQuickCreates('1')).toHaveLength(1)
  modal.dataset.prksOpenGeneration = '2'
  expect(state.pendingPerson('2')).toBeNull()
  expect(state.pendingQuickCreates('2')).toEqual([])
  state.personLocked.value = true
  state.reset()
  expect(state.pendingPerson('1')).toBeNull()
  expect(state.pendingQuickCreates('1')).toEqual([])
  expect(state.personLocked.value).toBe(false)
})
