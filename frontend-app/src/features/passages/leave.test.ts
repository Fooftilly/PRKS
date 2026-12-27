import { afterEach, describe, expect, it, vi } from 'vitest'
import { assessPassageTitleLeave, registerPassageTitleLeave } from './leave'
import type { LeaveProbe } from '../../lifecycle/tab-leave'

const BLOCKED = { status: 'rejected-unsaved-edit', feature: 'passage-title' }

function pane(value: string, generation = 3, held = 3) {
  return {
    tabId: 'main',
    generation,
    ui: {
      passageTitleDraft: { workId: 'W-1', passageId: 'PS-1', value, base: { title: 'Old', revision: 2 }, generation: held },
    } as Record<string, unknown>,
  }
}

afterEach(() => {
  delete window.prksConfirmUnsavedRouteLeave
  delete window.prksTabLeave
})

describe('Passage title leave', () => {
  it('lets a pane go without a changed title', async () => {
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    expect(await assessPassageTitleLeave(pane('Old'))).toBeNull()
    expect(await assessPassageTitleLeave({ tabId: 'main', generation: 3, ui: {} })).toBeNull()
    expect(await assessPassageTitleLeave(pane('Mine', 4, 3))).toBeNull()
    expect(window.prksConfirmUnsavedRouteLeave).not.toHaveBeenCalled()
  })

  it('asks before a changed title is discarded and keeps it on Keep editing', async () => {
    const owner = pane('Mine')
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    expect(await assessPassageTitleLeave(owner)).toEqual(BLOCKED)
    expect(window.prksConfirmUnsavedRouteLeave).toHaveBeenCalledWith({
      message: 'Your unsaved Passage title will be discarded.',
    })
    expect(owner.ui.passageTitleDraft).toBeDefined()
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => true)
    expect(await assessPassageTitleLeave(owner)).toBeNull()
    // A batch can still be rejected by another pane: the draft stays until its pane moves on.
    expect(owner.ui.passageTitleDraft).toBeDefined()
  })

  it('asks while a changed title waits after its Passage was deleted', async () => {
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const owner = {
      generation: 3,
      ui: {
        passageTitlesStranded: {
          workId: 'W-1', generation: 3,
          drafts: [{ workId: 'W-1', passageId: 'PS-1', value: 'Mine', base: { title: 'Old', revision: 2 } }],
        },
      },
    }
    expect(await assessPassageTitleLeave(owner)).toEqual(BLOCKED)
    expect(await assessPassageTitleLeave({ ...owner, generation: 4 })).toBeNull()
  })

  it('blocks without a confirmation dialog', async () => {
    expect(await assessPassageTitleLeave(pane('Mine'))).toEqual(BLOCKED)
  })

  it('names the changed titles of a pane, also one whose Passage left the list', () => {
    registerPassageTitleLeave(window)
    const owner = pane('Mine')
    owner.ui.passageTitlesStranded = { workId: 'W-1', generation: 3, drafts: [{ value: 'Of a deleted Passage' }] }
    expect(window.prksChangedPassageTitles!(owner)).toEqual(['Mine', 'Of a deleted Passage'])
    expect(window.prksChangedPassageTitles!(pane('Old'))).toEqual([])
    expect(window.prksChangedPassageTitles!(pane('Mine', 4, 3))).toEqual([])
  })

  it('registers one probe after the annotation comment', () => {
    const probes: LeaveProbe[] = []
    window.prksTabLeave = { registerProbe: (probe) => probes.push(probe) }
    registerPassageTitleLeave(window)
    expect(probes.map((probe) => [probe.id, probe.order])).toEqual([['passage-title', 70]])
  })
})
