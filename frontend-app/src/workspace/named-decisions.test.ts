import { describe, expect, it } from 'vitest'
import {
  archivesAfter,
  decideChange,
  decideDamagedChange,
  decideSwitchLink,
  obligationApplies,
  observeLink,
  type Change,
  type StoredState,
} from './named-decisions'

const live = (rev: number, page = 'pA', seq = 1, archives = 0): StoredState => ({ kind: 'live', archives, writer: { page, seq }, rev })
const change = (base: number, page = 'pB', seq = 1, archives = 0): Change => ({ archives, base, writer: { page, seq } })

describe('named workspace change decisions', () => {
  it('saves a change made over the current revision and advances it', () => {
    expect(decideChange(live(3), change(3))).toEqual({ outcome: 'saved', rev: 4, write: true })
  })
  it('refuses another page\'s change made over an older revision', () => {
    expect(decideChange(live(4), change(3))).toEqual({ outcome: 'stale', rev: 4 })
  })
  it('lets a later change of the same page follow its own earlier one', () => {
    expect(decideChange(live(4, 'pB', 1), change(3, 'pB', 2))).toEqual({ outcome: 'saved', rev: 5, write: true })
    expect(decideChange(live(4, 'pB', 2), change(3, 'pB', 2))).toEqual({ outcome: 'saved', rev: 4, write: false })
  })
  it('never writes into an archived, missing or re-archived workspace', () => {
    expect(decideChange({ kind: 'archived', archives: 1, writer: { page: 'pA', seq: 1 }, rev: 3 }, change(3, 'pB', 1, 1)).outcome).toBe('ended')
    expect(decideChange({ kind: 'missing' }, change(3)).outcome).toBe('ended')
    expect(decideChange(live(3, 'pA', 1, 2), change(3, 'pB', 1, 1)).outcome).toBe('ended')
  })
  it('stores a change to a damaged record unless a replay or a newer stored change decides it', () => {
    expect(decideDamagedChange(change(3), null, true)).toEqual({ outcome: 'kept' })
    expect(decideDamagedChange(change(3), null, false)).toEqual({ outcome: 'owed', store: true })
    expect(decideDamagedChange(change(3, 'pB', 1, 0), change(3, 'pA', 1, 1), false)).toEqual({ outcome: 'ended' })
    expect(decideDamagedChange(change(3, 'pB', 1), change(3, 'pB', 2), false)).toEqual({ outcome: 'owed', store: false })
    expect(decideDamagedChange(change(3, 'pB', 1), change(4, 'pA', 9), false)).toEqual({ outcome: 'stale', rev: 4 })
    expect(decideDamagedChange(change(5, 'pB', 1), change(4, 'pA', 9), false)).toEqual({ outcome: 'owed', store: true })
  })
  it('applies a stored change only to the live record of its archive count over its revision', () => {
    expect(obligationApplies(live(3), change(3))).toBe(true)
    expect(obligationApplies(live(4), change(3))).toBe(false)
    expect(obligationApplies(live(3, 'pA', 1, 1), change(3))).toBe(false)
    expect(obligationApplies(live(3), null)).toBe(false)
    expect(obligationApplies({ kind: 'missing' }, change(3))).toBe(false)
  })
})

describe('named workspace links', () => {
  it('ends a link when the workspace is archived, deleted or archived again, and learns newer revisions', () => {
    expect(observeLink({ archives: 0, rev: 2 }, live(5))).toEqual({ ends: false, rev: 5 })
    expect(observeLink({ archives: 0, rev: 6 }, live(5))).toEqual({ ends: false, rev: 6 })
    expect(observeLink({ archives: 0, rev: 2 }, { kind: 'damaged' })).toEqual({ ends: false, rev: 2 })
    expect(observeLink({ archives: 0, rev: 2 }, { kind: 'missing' })).toEqual({ ends: true })
    expect(observeLink({ archives: 0, rev: 2 }, live(5, 'pA', 1, 1))).toEqual({ ends: true })
  })
  it('counts an archive once', () => {
    expect(archivesAfter(1, false, true)).toBe(2)
    expect(archivesAfter(2, true, true)).toBe(2)
    expect(archivesAfter(2, true, false)).toBe(2)
  })
  it('links a switch at the revision the open layout came from', () => {
    expect(decideSwitchLink(live(5), null, null, 's1', true)).toEqual({ linked: true, archives: 0, rev: 5, stage: false })
    expect(decideSwitchLink(live(5), null, null, 's1', false)).toEqual({ linked: true, archives: 0, rev: 5, stage: true })
    expect(decideSwitchLink(live(5), null, { revision: 3, archives: 0 }, 's1', false)).toEqual({ linked: true, archives: 0, rev: 3, stage: true })
    expect(decideSwitchLink(live(5), null, { revision: 3, archives: 0 }, 's1', true)).toEqual({ linked: true, archives: 0, rev: 5, stage: false })
    expect(decideSwitchLink(live(5), null, { revision: 3, archives: 1 }, 's1', false)).toEqual({ linked: false })
    expect(decideSwitchLink(null, null, { revision: 3, archives: 0 }, 's1', false)).toEqual({ linked: true, archives: 0, rev: 3, stage: true })
    expect(decideSwitchLink(null, null, null, 's1', false)).toEqual({ linked: false })
    expect(decideSwitchLink({ kind: 'archived', archives: 1, writer: { page: 'p', seq: 1 }, rev: 5 }, null, null, 's1', false)).toEqual({ linked: false })
  })
  it('returns a cancelled switch to the link it set aside', () => {
    const aside = { archives: 0, rev: 2, shape: 's1' }
    expect(decideSwitchLink({ kind: 'damaged' }, aside, null, 's2', false)).toEqual({ linked: true, archives: 0, rev: 2, stage: true })
    expect(decideSwitchLink(null, aside, null, 's1', false)).toEqual({ linked: true, archives: 0, rev: 2, stage: false })
    expect(decideSwitchLink(live(5), aside, null, 's2', false)).toEqual({ linked: true, archives: 0, rev: 2, stage: true })
    expect(decideSwitchLink(live(5, 'pA', 1, 1), aside, null, 's2', false)).toEqual({ linked: false })
  })
})
