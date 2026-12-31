import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import worksSource from '../../../frontend/js/components/works.js?raw'
import workspaceTabsSource from '../../../frontend/js/workspace-tabs.js?raw'
import uiSource from '../../../frontend/js/ui.js?raw'
import workNoteRecoverySource from '../../../frontend/js/work-note-recovery.js?raw'
import workNotesStateSource from '../../../frontend/js/work-notes-state.js?raw'
import {
  abandonBlocked,
  adoptConfirmed,
  beginSave,
  continueEdits,
  createNoteSave,
  editNote,
  handOffNoteSave,
  noteSaveView,
  restoreNote,
  saveInFlight,
  settleSave,
  type NoteSave,
  type NoteSaveOutcome,
} from './note-save'

describe('note save session', () => {
  it('commits only the text its newest save sent', () => {
    const save = createNoteSave('a')
    editNote(save, 'ab')
    const first = beginSave(save, 'ab')
    editNote(save, 'abc')
    expect(settleSave(save, first, 'saved')).toBe(true)
    expect(save.state).toBe('drafting')
    const second = beginSave(save, 'abc')
    expect(settleSave(save, second, 'saved')).toBe(true)
    expect(save.state).toBe('committed')
    expect(save.text).toBe('abc')
  })

  it('ignores an older save that answers after a newer one started', () => {
    const save = createNoteSave('')
    const first = beginSave(save, 'x')
    const second = beginSave(save, 'xy')
    const before = { ...save }
    expect(settleSave(save, first, 'refused')).toBe(false)
    expect(save).toEqual(before)
    expect(noteSaveView(save)).toMatchObject({ saving: true, error: false })
    expect(settleSave(save, second, 'saved')).toBe(true)
    expect(settleSave(save, second, 'refused')).toBe(false)
    expect(save.state).toBe('committed')
  })

  it('maps each outcome to its state', () => {
    const outcomes: Array<[NoteSaveOutcome, string]> = [
      ['saved', 'committed'], ['scope_busy', 'blocked'], ['retry', 'drafting'], ['refused', 'error'],
    ]
    for (const [outcome, state] of outcomes) {
      const save = createNoteSave('')
      settleSave(save, beginSave(save, 'n'), outcome)
      expect(save.state).toBe(state)
    }
  })

  it('hands off only a settled committed session, keeping its token', () => {
    const save = createNoteSave('')
    expect(() => handOffNoteSave({ ...save, state: 'drafting' })).toThrow(TypeError)
    settleSave(save, beginSave(save, 'kept'), 'saved')
    const next = handOffNoteSave(save)
    expect(next).toMatchObject({ text: 'kept', state: 'committed', editGeneration: 0, latestSaveToken: 1, settledSaveToken: 1 })
    beginSave(save, 'newer')
    expect(() => handOffNoteSave(save)).toThrow(TypeError)
  })

  it('adopts another save only for the same text with nothing in flight', () => {
    const save = createNoteSave('')
    editNote(save, 'x')
    expect(adoptConfirmed(save, 'y')).toBe(false)
    beginSave(save, 'x')
    expect(adoptConfirmed(save, 'x')).toBe(false)
    expect(save.state).toBe('saving')
    const other = createNoteSave('')
    editNote(other, 'x')
    expect(adoptConfirmed(other, 'x')).toBe(true)
    expect(other.state).toBe('committed')
  })

  it('counts a save of text it never saw typed as an edit', () => {
    const save = createNoteSave('a')
    beginSave(save, 'b')
    expect(save.editGeneration).toBe(1)
    expect(save.latestSaveEditGeneration).toBe(1)
  })

  it('abandons only a blocked body', () => {
    const save = createNoteSave('')
    expect(() => abandonBlocked(save)).toThrow(TypeError)
    settleSave(save, beginSave(save, 'b'), 'scope_busy')
    abandonBlocked(save)
    expect(noteSaveView(save)).toMatchObject({ error: true, tab: 'error' })
  })

  it('restores without numbering edits back', () => {
    const save = createNoteSave('')
    editNote(save, 'a')
    editNote(save, 'ab')
    settleSave(save, beginSave(save, 'ab'), 'saved')
    restoreNote(save, 'abc', 1, 'blocked')
    expect(save.editGeneration).toBe(2)
    expect(save.state).toBe('blocked')
    continueEdits(save, 7)
    expect(save.editGeneration).toBe(7)
    expect(() => restoreNote(save, 'x', 1, 'saving' as 'drafting')).toThrow(TypeError)
  })

  it('refuses a corrupt session', () => {
    const save = createNoteSave('')
    save.settledSaveToken = 3
    expect(() => editNote(save, 'x')).toThrow(TypeError)
    expect(() => saveInFlight({ ...createNoteSave(''), state: 'queued' as 'saving' })).toThrow(TypeError)
  })

  it('derives the tab marker from the most urgent state', () => {
    expect(noteSaveView(null).tab).toBe('')
    const save = createNoteSave('')
    editNote(save, 'a')
    expect(noteSaveView(save).tab).toBe('drafting')
    beginSave(save, 'a')
    expect(noteSaveView(save).tab).toBe('saving')
  })
})

type Step =
  | { kind: 'edit'; text: string }
  | { kind: 'begin' }
  | { kind: 'settle'; pick: number; outcome: NoteSaveOutcome }
  | { kind: 'restore'; text: string; generation: number; blocked: boolean }
  | { kind: 'abandon' }
  | { kind: 'adopt'; text: string }

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant('edit' as const), text: fc.constantFrom('a', 'b', 'c', '') }),
  fc.constant({ kind: 'begin' as const }),
  fc.record({
    kind: fc.constant('settle' as const),
    pick: fc.nat(8),
    outcome: fc.constantFrom<NoteSaveOutcome>('saved', 'scope_busy', 'retry', 'refused'),
  }),
  fc.record({
    kind: fc.constant('restore' as const),
    text: fc.constantFrom('a', 'r'),
    generation: fc.nat(6),
    blocked: fc.boolean(),
  }),
  fc.constant({ kind: 'abandon' as const }),
  fc.record({ kind: fc.constant('adopt' as const), text: fc.constantFrom('a', 'b', '') }),
)

describe('generated note save orders', () => {
  it('never claims saved for text no settled save holds, and never lets an old answer win', async () => {
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const save: NoteSave = createNoteSave('')
        const sent = new Map<number, { text: string; generation: number }>()
        const answered = new Set<number>()
        let confirmed: { token: number; text: string; generation: number } | null = null
        for (const s of steps) {
          const before = { ...save }
          if (s.kind === 'edit') editNote(save, s.text)
          else if (s.kind === 'begin') {
            const token = beginSave(save, save.text)
            sent.set(token, { text: save.text, generation: save.editGeneration })
          } else if (s.kind === 'settle') {
            const open = [...sent.keys()].filter((t) => !answered.has(t))
            if (!open.length) continue
            const token = open[s.pick % open.length]!
            answered.add(token)
            const applied = settleSave(save, token, s.outcome)
            expect(applied).toBe(token === before.latestSaveToken && token > before.settledSaveToken)
            if (!applied) expect(save).toEqual(before)
            if (applied && s.outcome === 'saved') confirmed = { token, ...sent.get(token)! }
          } else if (s.kind === 'restore') {
            if (saveInFlight(save)) continue
            restoreNote(save, s.text, s.generation, s.blocked ? 'blocked' : 'drafting')
          } else if (s.kind === 'adopt') {
            const adopted = adoptConfirmed(save, s.text)
            expect(adopted).toBe(!before.latestSaveToken || before.latestSaveToken === before.settledSaveToken ? before.text === s.text : false)
            if (!adopted) continue
            confirmed = { token: save.latestSaveToken, text: s.text, generation: save.editGeneration }
          } else if (save.state === 'blocked') abandonBlocked(save)
          else continue

          expect(save.editGeneration).toBeGreaterThanOrEqual(before.editGeneration)
          expect(save.latestSaveToken).toBeGreaterThanOrEqual(before.latestSaveToken)
          expect(save.settledSaveToken).toBeGreaterThanOrEqual(before.settledSaveToken)
          const view = noteSaveView(save)
          expect(view.saving).toBe(save.latestSaveToken > save.settledSaveToken)
          if (save.state === 'committed' && (save.latestSaveToken > 0 || confirmed)) {
            expect(confirmed).not.toBeNull()
            expect(confirmed!.token).toBe(save.latestSaveToken)
            expect(confirmed!.text).toBe(save.text)
            expect(confirmed!.generation).toBe(save.editGeneration)
          }
        }
      }),
      { numRuns: 500 },
    )
  })
})

describe('save state owner', () => {
  const SAVE_FIELD_WRITE = /\.(state|text|editGeneration|latestSaveToken|latestSaveEditGeneration|settledSaveToken|saveSequence|saveError|pendingSave|drafting)\s*(=(?!=)|\+\+|\+=|--|-=)/g

  it('leaves every note session save field write to this module', () => {
    const sources = [
      ['works.js', worksSource],
      ['ui.js', uiSource],
      ['work-note-recovery.js', workNoteRecoverySource],
      ['work-notes-state.js', workNotesStateSource],
      ['workspace-tabs.js', workspaceTabsSource],
    ] as const
    for (const [name, source] of sources) {
      const writes = [...source.matchAll(SAVE_FIELD_WRITE)].map((m) => {
        const line = source.slice(0, m.index).split('\n').length
        return name + ':' + line + ' ' + source.split('\n')[line - 1]!.trim()
      })
      expect(writes).toEqual([])
    }
  })
})
