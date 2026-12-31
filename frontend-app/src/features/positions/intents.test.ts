import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserPositionIntents, type PositionIntents } from './intents'
import type { ModalConfirmOptions, ModalPromptOptions } from '../../modal/types'
import type { AskText } from '../research-text/text-edit'
import type { PositionDetail } from './types'

afterEach(() => {
  vi.unstubAllGlobals()
  delete window.prksPromptTextDialog
  delete window.prksAlertDialog
  delete window.prksNavigate
  delete window.prksGraphFocusHash
  delete window.createPosition
  delete window.updatePosition
  delete window.deletePosition
  delete window.fetchPositions
  delete window.fetchArguments
  delete window.createArgument
  delete window.prksConfirmDialog
  delete window.prksConfirmDestructive
  delete window.prksNormalizeConceptKey
})

function position(partial?: Partial<PositionDetail>): PositionDetail {
  return {
    id: 'P1',
    name: 'One',
    description: '',
    arguments: [],
    ...partial,
  }
}

function indexOwner(current = true) {
  return {
    tabId: 'tab-main',
    isCurrent: () => current,
    lastResolvedRoute: { name: 'positions' as const },
  }
}

function detailOwner(owned: () => boolean = () => true) {
  return {
    tabId: 'tab-main',
    isCurrent: owned,
    lastResolvedRoute: { name: 'position-detail' as const },
    ui: { positionEditing: false },
  }
}

function answerPrompts(...answers: (string | null)[]) {
  const prompt = vi.fn(async (_options: ModalPromptOptions) => answers.shift() ?? null)
  window.prksPromptTextDialog = prompt
  return prompt
}

const changedElsewhere = (current: string) =>
  Object.assign(new Error('Changed elsewhere.'), { code: 'changed_elsewhere', current })

/** The page of the Position answers with what the dialog mock holds. */
const ask: AskText = (options) => window.prksPromptTextDialog!({ title: '', ...options })

describe('browserPositionIntents', () => {
  it('creates a Position and navigates the owning tab', async () => {
    window.prksPromptTextDialog = vi.fn(async () => '  Local claim  ')
    const createPosition = vi.fn(async () => ({ id: 'P-new', name: 'Local claim' }))
    window.createPosition = createPosition
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const intents = browserPositionIntents(indexOwner(), 4)
    await intents.create()
    expect(createPosition).toHaveBeenCalledWith({ name: 'Local claim' })
    expect(navigate).toHaveBeenCalledWith('#/positions/P-new', { tabId: 'tab-main' })
  })

  it('does not create after the owning index route is gone', async () => {
    window.prksPromptTextDialog = vi.fn(async () => 'Name')
    const createPosition = vi.fn()
    window.createPosition = createPosition
    const intents = browserPositionIntents(
      { tabId: 't', isCurrent: () => false, lastResolvedRoute: { name: 'positions' } },
      1,
    )
    await intents.create()
    expect(createPosition).not.toHaveBeenCalled()
  })

  it('reports create failure only while the index still owns the route', async () => {
    window.prksPromptTextDialog = vi.fn(async () => 'Name')
    window.createPosition = vi.fn(async () => {
      throw new Error('queue down')
    })
    const alertFn = vi.fn(async () => {})
    window.prksAlertDialog = alertFn
    await browserPositionIntents(indexOwner(), 1).create()
    expect(alertFn).toHaveBeenCalledWith({
      title: 'Could not create Position',
      message: 'queue down',
    })

    alertFn.mockClear()
    let current = true
    window.createPosition = vi.fn(async () => {
      current = false
      throw new Error('late')
    })
    await browserPositionIntents(
      { tabId: 't', isCurrent: () => current, lastResolvedRoute: { name: 'positions' } },
      2,
    ).create()
    expect(alertFn).not.toHaveBeenCalled()
  })

  it('navigates view-in-graph through the canonical hash helper', () => {
    window.prksGraphFocusHash = (kind, id) => `#/graph?focus=${kind}:${id}`
    const navigate = vi.fn()
    window.prksNavigate = navigate
    browserPositionIntents(indexOwner(), 1).viewGraph(position({ id: 'P9' }))
    expect(navigate).toHaveBeenCalledWith('#/graph?focus=position:P9', { tabId: 'tab-main' })
  })

  it('saves a rename against the name the prompt showed and refreshes the page', async () => {
    const prompt = answerPrompts('Two')
    const update = vi.fn(async () => ({ id: 'P1' }))
    window.updatePosition = update
    const navigate = vi.fn()
    window.prksNavigate = navigate
    await browserPositionIntents(detailOwner(), 1).rename(position())
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ defaultValue: 'One' }))
    expect(update).toHaveBeenCalledWith('P1', { name: 'Two' }, { shown: { name: 'One' } })
    expect(navigate).toHaveBeenCalledWith('#/positions/P1', { replace: true, tabId: 'tab-main' })
  })

  it.each([['the same name', 'One'], ['a blank name', '   '], ['Cancel', null]])(
    'writes nothing for %s', async (_case, answer) => {
      answerPrompts(answer)
      const update = vi.fn()
      window.updatePosition = update
      await browserPositionIntents(detailOwner(), 1).rename(position())
      expect(update).not.toHaveBeenCalled()
    })

  it('clears a description', async () => {
    answerPrompts('')
    const update = vi.fn(async () => ({ id: 'P1' }))
    window.updatePosition = update
    await browserPositionIntents(detailOwner(), 1).editDescription(position({ description: 'Body' }), ask)
    expect(update).toHaveBeenCalledWith('P1', { description: '' }, { shown: { description: 'Body' } })
  })

  it('keeps the draft and shows the newer text when the description changed elsewhere', async () => {
    const prompt = answerPrompts('My draft', 'My draft')
    const update = vi.fn()
      .mockRejectedValueOnce(changedElsewhere('Their text'))
      .mockResolvedValueOnce({ id: 'P1' })
    window.updatePosition = update
    await browserPositionIntents(detailOwner(), 1).editDescription(position({ description: 'Old' }), ask)
    const again = prompt.mock.calls[1]![0]
    expect(again.defaultValue).toBe('My draft')
    expect(again.message).toContain('Their text')
    expect(update).toHaveBeenLastCalledWith('P1', { description: 'My draft' }, { shown: { description: 'Their text' } })
  })

  it('keeps the typed text when the save is refused', async () => {
    const prompt = answerPrompts('My draft', 'My draft')
    const update = vi.fn()
      .mockRejectedValueOnce(new Error('Try again shortly.'))
      .mockResolvedValueOnce({ id: 'P1' })
    window.updatePosition = update
    await browserPositionIntents(detailOwner(), 1).editDescription(position({ description: 'Old' }), ask)
    expect(prompt.mock.calls[1]![0]).toMatchObject({ defaultValue: 'My draft', message: 'Try again shortly.', unsaved: true })
    expect(update).toHaveBeenLastCalledWith('P1', { description: 'My draft' }, { shown: { description: 'Old' } })
  })

  it('shows the newer value on the page when the conflicting edit is cancelled', async () => {
    answerPrompts('Mine', null)
    window.updatePosition = vi.fn(async () => { throw changedElsewhere('Theirs') })
    const navigate = vi.fn()
    window.prksNavigate = navigate
    await browserPositionIntents(detailOwner(), 1).rename(position())
    expect(window.updatePosition).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('#/positions/P1', { replace: true, tabId: 'tab-main' })
  })

  it('writes nothing when the page changed while the prompt was open', async () => {
    let owned = true
    window.prksPromptTextDialog = vi.fn(async () => { owned = false; return 'Two' })
    const update = vi.fn()
    window.updatePosition = update
    await browserPositionIntents(detailOwner(() => owned), 1).rename(position())
    expect(update).not.toHaveBeenCalled()
  })

  it('holds the reconnect refresh off until the edit ends', async () => {
    const owner = detailOwner()
    const editing: boolean[] = []
    window.prksPromptTextDialog = vi.fn(async () => {
      editing.push(owner.ui.positionEditing)
      return editing.length === 1 ? 'Typed' : null
    })
    window.updatePosition = vi.fn(async () => {
      editing.push(owner.ui.positionEditing)
      throw changedElsewhere('Newer')
    })
    await browserPositionIntents(owner, 1).editDescription(position(), ask)
    expect(editing).toEqual([true, true, true])
    expect(owner.ui.positionEditing).toBe(false)
  })

  it.each<[string, (intents: PositionIntents) => Promise<void> | void]>([
    ['New Position', intents => intents.create()],
    ['New Argument', intents => intents.createArgument(position(), 'argument')],
    ['New Stance', intents => intents.createArgument(position(), 'stance')],
    ['Delete', intents => intents.remove(position())],
  ])('holds the reconnect refresh off while %s is open', async (_name, open) => {
    const owner = detailOwner()
    const held: boolean[] = []
    const dialog = async () => { held.push(owner.ui.positionEditing); return null }
    window.prksPromptTextDialog = dialog
    window.prksConfirmDestructive = dialog as unknown as typeof window.prksConfirmDestructive
    await open(browserPositionIntents(owner, 1))
    expect(held).toEqual([true])
    expect(owner.ui.positionEditing).toBe(false)
  })

  it('opens no second dialog until the preceding save settles', async () => {
    const owner = detailOwner()
    let settle = () => {}
    const prompt = vi.fn<() => Promise<string | null>>(async () => null).mockResolvedValueOnce('Two')
    window.prksPromptTextDialog = prompt
    window.updatePosition = vi.fn(() => new Promise<{ id?: string }>(resolve => { settle = () => resolve({}) }))
    const intents = browserPositionIntents(owner, 1)
    const first = intents.editDescription(position(), ask)
    await vi.waitFor(() => expect(window.updatePosition).toHaveBeenCalledTimes(1))
    await intents.rename(position())
    await intents.createArgument(position(), 'argument')
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(owner.ui.positionEditing).toBe(true)
    settle()
    await first
    await intents.rename(position())
    expect(prompt).toHaveBeenCalledTimes(2)
  })

  it('explains why a targeted Position cannot be deleted, and does not ask', async () => {
    const alert = vi.fn(async (_options: ModalConfirmOptions) => {})
    window.prksAlertDialog = alert
    const confirm = vi.fn()
    window.prksConfirmDestructive = confirm
    const row = { id: 'A1', name: 'Reply', kind: 'argument' as const, verdict_id: 'supports', verdict_label: 'supports' }
    await browserPositionIntents(detailOwner(), 1).remove(position({ arguments: [row] }))
    expect(alert.mock.calls[0]![0].message).toContain('1')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('deletes only after the confirmation, then opens the list', async () => {
    const remove = vi.fn(async () => ({}))
    window.deletePosition = remove as unknown as typeof window.deletePosition
    const navigate = vi.fn()
    window.prksNavigate = navigate
    window.prksConfirmDestructive = vi.fn(async () => false)
    await browserPositionIntents(detailOwner(), 1).remove(position())
    expect(remove).not.toHaveBeenCalled()
    window.prksConfirmDestructive = vi.fn(async () => true)
    await browserPositionIntents(detailOwner(), 1).remove(position())
    expect(remove).toHaveBeenCalledWith('P1', 'One')
    expect(navigate).toHaveBeenCalledWith('#/positions', { replace: true, tabId: 'tab-main' })
  })

  it.each([
    ['argument' as const, 'supports'],
    ['stance' as const, 'holds'],
  ])('creates a new %s that already targets the Position', async (kind, verdict) => {
    answerPrompts(' Reply ')
    const create = vi.fn(async () => ({ id: 'A9' }))
    window.createArgument = create as unknown as typeof window.createArgument
    const navigate = vi.fn()
    window.prksNavigate = navigate
    await browserPositionIntents(detailOwner(), 1).createArgument(position(), kind)
    expect(create).toHaveBeenCalledWith({
      name: 'Reply', kind, targets: [{ type: 'position', id: 'P1', verdict_id: verdict }],
    })
    expect(navigate).toHaveBeenCalledWith('#/arguments/A9', { tabId: 'tab-main' })
  })

  describe('with a Position that has the same name', () => {
    function sameName(answer: 'open' | 'another' | 'cancel') {
      answerPrompts(' ONE ')
      window.prksNormalizeConceptKey = value => String(value).trim().toLowerCase()
      window.fetchPositions = vi.fn(async () => [{ id: 'P1', name: 'One' }]) as unknown as typeof window.fetchPositions
      window.prksConfirmDialog = vi.fn(async (options: ModalConfirmOptions) => {
        if (answer === 'another') options.onAlternative?.()
        return answer === 'open'
      })
      const create = vi.fn(async () => ({ id: 'P2' }))
      window.createPosition = create as unknown as typeof window.createPosition
      const navigate = vi.fn()
      window.prksNavigate = navigate
      return { create, navigate }
    }

    it('opens it', async () => {
      const { create, navigate } = sameName('open')
      await browserPositionIntents(indexOwner(), 1).create()
      expect(create).not.toHaveBeenCalled()
      expect(navigate).toHaveBeenCalledWith('#/positions/P1', { tabId: 'tab-main' })
    })

    it('creates another on request', async () => {
      const { create, navigate } = sameName('another')
      await browserPositionIntents(indexOwner(), 1).create()
      expect(create).toHaveBeenCalledWith({ name: 'ONE' })
      expect(navigate).toHaveBeenCalledWith('#/positions/P2', { tabId: 'tab-main' })
    })

    it('waits for the dialog of another pane', async () => {
      sameName('cancel')
      vi.useFakeTimers()
      let open = true
      window.prksIsModalConfirmOpen = () => open
      const creating = browserPositionIntents(indexOwner(), 1).create()
      await vi.advanceTimersByTimeAsync(500)
      expect(window.prksConfirmDialog).not.toHaveBeenCalled()
      open = false
      await vi.advanceTimersByTimeAsync(500)
      await creating
      expect(window.prksConfirmDialog).toHaveBeenCalledTimes(1)
      vi.useRealTimers()
      delete window.prksIsModalConfirmOpen
    })

    it('does nothing on Cancel', async () => {
      const { create, navigate } = sameName('cancel')
      await browserPositionIntents(indexOwner(), 1).create()
      expect(create).not.toHaveBeenCalled()
      expect(navigate).not.toHaveBeenCalled()
    })

    it('creates when the list cannot be read', async () => {
      const { create } = sameName('cancel')
      window.fetchPositions = vi.fn(async () => { throw new Error('offline') })
      await browserPositionIntents(indexOwner(), 1).create()
      expect(create).toHaveBeenCalled()
    })
  })
})
