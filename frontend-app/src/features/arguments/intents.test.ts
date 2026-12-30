import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  argumentSourcePickerItems,
  argumentTargetPickerItems,
  browserArgumentIntents,
  type ArgumentIntentOwner,
} from './intents'
import type { ArgumentDetail, ArgumentEditorDraft } from './types'

/** The classic durable delete that the Vue intents MUST NOT call. */
const classicWindow = window as Window & { prksDeleteArgumentDurably?: (argumentId: string) => Promise<unknown> }

afterEach(() => {
  vi.unstubAllGlobals()
  delete window.prksPromptTextDialog
  delete window.prksNavigate
  delete window.prksAlertDialog
  delete window.prksConfirmDestructive
  delete window.prksPrepareArgumentEdit
  delete window.prksCommitArgumentEditorDraft
  delete classicWindow.prksDeleteArgumentDurably
  delete window.deleteArgument
  delete window.prksArgumentSaveMessage
  delete window.prksTabContextOwnsEntityRoute
  delete window.prksOpenResearchPicker
  delete window.prksGraphFocusHash
  delete window.createArgument
  delete window.fetchArguments
  delete window.fetchPositions
  delete window.fetchWorks
})

function argument(partial: Partial<ArgumentDetail> = {}): ArgumentDetail {
  return {
    id: 'A1',
    name: 'Base',
    kind: 'argument',
    main_text: 'Body',
    targets: [],
    sources: [],
    responses: [],
    mentions: [],
    verdicts: [{ id: 'supports', label: 'Supports' }],
    ...partial,
  }
}

function detailOwner(overrides: Partial<ArgumentIntentOwner> = {}): ArgumentIntentOwner {
  return {
    tabId: 'tab-main',
    isCurrent: () => true,
    lastResolvedRoute: { name: 'argument-detail' },
    getEntity: () => ({ id: 'A1' }),
    ui: { argumentEditing: false },
    ...overrides,
  }
}

const draft: ArgumentEditorDraft = {
  name: 'Base',
  kind: 'argument',
  main_text: 'Body',
  targets: [],
  sources: [],
}

describe('Argument intents', () => {
  it('creates an Argument or Stance and a response with the parent target', async () => {
    window.prksPromptTextDialog = vi.fn(async () => 'Reply')
    window.createArgument = vi.fn(async () => ({ id: 'A9' }))
    window.prksNavigate = vi.fn()
    window.prksTabContextOwnsEntityRoute = () => true
    const owner = detailOwner()
    await browserArgumentIntents(owner, 4).createResponse(argument())
    expect(window.createArgument).toHaveBeenCalledWith({
      name: 'Reply',
      kind: 'argument',
      targets: [{ type: 'argument', id: 'A1', verdict_id: 'opposes' }],
    })
    expect(window.prksNavigate).toHaveBeenCalledWith('#/arguments/A9', { tabId: 'tab-main' })

    window.prksPromptTextDialog = vi.fn(async () => 'Local stance')
    const index = browserArgumentIntents(
      { tabId: 'tab-main', isCurrent: () => true, lastResolvedRoute: { name: 'arguments' } },
      1,
    )
    await index.create('stance')
    expect(window.createArgument).toHaveBeenLastCalledWith({ name: 'Local stance', kind: 'stance' })
  })

  it('shows the create API message instead of mapping it again', async () => {
    const useful = 'That part of this Argument is syncing or needs a decision. Try again shortly.'
    window.prksPromptTextDialog = vi.fn(async () => 'Reply')
    window.createArgument = vi.fn(async () => {
      throw new Error(useful)
    })
    window.prksArgumentSaveMessage = () => 'Could not create this Argument locally. Please retry.'
    const alertFn = vi.fn(async () => {})
    window.prksAlertDialog = alertFn
    window.prksTabContextOwnsEntityRoute = () => true
    await browserArgumentIntents(detailOwner(), 4).createResponse(argument())
    expect(alertFn).toHaveBeenCalledWith({ title: 'Could not create response', message: useful })

    alertFn.mockClear()
    window.prksPromptTextDialog = vi.fn(async () => 'Named')
    await browserArgumentIntents(
      { tabId: 'tab-main', isCurrent: () => true, lastResolvedRoute: { name: 'arguments' } },
      1,
    ).create('stance')
    expect(alertFn).toHaveBeenCalledWith({ title: 'Could not create Stance', message: useful })
  })

  it('does not create a response after the pane leaves while the prompt is open', async () => {
    let release = (_name: string | null) => {}
    window.prksPromptTextDialog = () =>
      new Promise((resolve) => {
        release = resolve
      })
    window.createArgument = vi.fn(async () => ({ id: 'A9' }))
    window.prksNavigate = vi.fn()
    let current = true
    window.prksTabContextOwnsEntityRoute = () => current
    const pending = browserArgumentIntents(detailOwner({ isCurrent: () => current }), 4).createResponse(
      argument(),
    )
    current = false
    release('Reply')
    await pending
    expect(window.createArgument).not.toHaveBeenCalled()
    expect(window.prksNavigate).not.toHaveBeenCalled()
  })

  it('saves through the commit API and ignores a stale completion', async () => {
    const commit = vi.fn(async () => ({ id: 'A1' }))
    window.prksCommitArgumentEditorDraft = commit
    window.prksNavigate = vi.fn()
    window.prksTabContextOwnsEntityRoute = () => true
    const owner = detailOwner()
    const session = { argument_id: 'A1' }
    const saved = await browserArgumentIntents(owner, 2).save('A1', {
      ...draft,
      name: 'Renamed',
    }, session)
    expect(saved).toBe(true)
    expect(commit).toHaveBeenCalledWith('A1', expect.objectContaining({ name: 'Renamed' }), session)
    expect(owner.ui?.argumentEditing).toBe(false)
    expect(window.prksNavigate).toHaveBeenCalledWith('#/arguments/A1', {
      replace: true,
      tabId: 'tab-main',
    })

    let current = true
    window.prksTabContextOwnsEntityRoute = () => current
    window.prksCommitArgumentEditorDraft = vi.fn(async () => {
      current = false
      return { id: 'A1' }
    })
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const stale = await browserArgumentIntents(detailOwner({ isCurrent: () => current }), 3).save(
      'A1',
      draft,
      { argument_id: 'A1' },
    )
    expect(stale).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('reports save and delete failure only while the generation still owns the route', async () => {
    window.prksCommitArgumentEditorDraft = vi.fn(async () => {
      throw new Error('revision')
    })
    window.prksArgumentSaveMessage = (_err, fallback) => `mapped ${fallback}`
    const alertFn = vi.fn(async () => {})
    window.prksAlertDialog = alertFn
    window.prksTabContextOwnsEntityRoute = () => true
    const failed = await browserArgumentIntents(detailOwner(), 1).save('A1', draft, { argument_id: 'A1' })
    expect(failed).toBe(false)
    expect(alertFn).toHaveBeenCalledWith({ title: 'Could not save', message: 'mapped localSave.argument.failed.save' })

    alertFn.mockClear()
    window.prksCommitArgumentEditorDraft = vi.fn(async () => {
      throw new Error('late')
    })
    await browserArgumentIntents(detailOwner({ isCurrent: () => false }), 9).save('A1', draft, { argument_id: 'A1' })
    expect(alertFn).not.toHaveBeenCalled()

    window.prksTabContextOwnsEntityRoute = () => true
    window.prksConfirmDestructive = vi.fn(async () => false)
    window.deleteArgument = vi.fn()
    classicWindow.prksDeleteArgumentDurably = vi.fn()
    await browserArgumentIntents(detailOwner(), 1).remove(argument())
    expect(window.prksConfirmDestructive).toHaveBeenCalledWith(
      expect.objectContaining({ confirmLabel: 'Delete Argument', title: 'Delete Argument?' }),
    )
    expect(window.deleteArgument).not.toHaveBeenCalled()
    expect(classicWindow.prksDeleteArgumentDurably).not.toHaveBeenCalled()

    await browserArgumentIntents(detailOwner(), 1).remove(argument({ kind: 'stance' }))
    expect(window.prksConfirmDestructive).toHaveBeenLastCalledWith(
      expect.objectContaining({ confirmLabel: 'Delete Stance', title: 'Delete Stance?' }),
    )

    window.prksConfirmDestructive = vi.fn(async () => true)
    const useful = 'This Argument is being deleted, so it cannot be changed.'
    window.deleteArgument = vi.fn(async () => {
      throw new Error(useful)
    })
    window.prksArgumentSaveMessage = () => 'Could not delete this Argument locally. Please retry.'
    await browserArgumentIntents(detailOwner(), 1).remove(argument())
    expect(window.deleteArgument).toHaveBeenCalledWith('A1', 'Base')
    expect(classicWindow.prksDeleteArgumentDurably).not.toHaveBeenCalled()
    expect(alertFn).toHaveBeenCalledWith({ title: 'Cannot delete', message: useful })

    window.prksNavigate = vi.fn()
    window.deleteArgument = vi.fn(async () => ({ status: 'deleted' }))
    await browserArgumentIntents(detailOwner(), 1).remove(argument())
    expect(window.prksNavigate).toHaveBeenCalledWith('#/arguments', {
      replace: true,
      tabId: 'tab-main',
    })
  })

  it('names what blocks a delete before it starts', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksAlertDialog = vi.fn(async () => undefined)
    window.deleteArgument = vi.fn(async () => ({ status: 'deleted' }))
    window.prksNavigate = vi.fn()
    const mentioned = argument({ mentions: [{ id: 'W1', href: '#/works/W1', title: 'Notes' }] })

    window.fetchArgumentUsage = vi.fn(async () => ({ mentions: 1, responses: 2 }))
    await browserArgumentIntents(detailOwner(), 1).remove(argument())
    expect(window.prksAlertDialog).toHaveBeenLastCalledWith({
      title: 'Cannot delete',
      message: '2 Arguments or Stances respond to “Base”. Remove it from “Responds to” in each one first. ' +
        '1 research note mentions “Base”. Remove that mention first. This page lists them.',
    })
    expect(window.prksNavigate).toHaveBeenLastCalledWith('#/arguments/A1', { replace: true, tabId: 'tab-main' })
    vi.mocked(window.prksNavigate).mockClear()
    window.fetchArgumentUsage = vi.fn(async () => ({ mentions: 1, responses: 0 }))
    await browserArgumentIntents(detailOwner(), 1).remove(mentioned)
    expect(window.prksAlertDialog).toHaveBeenCalledTimes(2)
    expect(window.prksNavigate).not.toHaveBeenCalled()
    expect(window.deleteArgument).not.toHaveBeenCalled()

    window.fetchArgumentUsage = vi.fn(async () => ({ mentions: 0, responses: 0 }))
    await browserArgumentIntents(detailOwner(), 1).remove(mentioned)
    expect(window.deleteArgument).toHaveBeenCalledOnce()
    delete window.fetchArgumentUsage
  })

  it('excludes the Argument being edited from the target picker and uses the Work picker for sources', async () => {
    const items = argumentTargetPickerItems(
      [
        { id: 'A1', name: 'Self', kind: 'argument' },
        { id: 'A2', name: 'Other', kind: 'stance' },
      ],
      [{ id: 'P1', name: 'Position' }],
      'A1',
    )
    expect(items.map((item) => item.id)).toEqual(['P1', 'A2'])
    expect(items.map((item) => [item.kind, item.argumentKind])).toEqual([['Position', undefined], ['Stance', 'stance']])
    window.prksI18n!.setPreference('en-XA')
    try {
      const shown = [...argumentTargetPickerItems([{ id: 'A2', name: 'Other', kind: 'stance' }], [{ id: 'P1' }], ''), ...argumentSourcePickerItems([{ id: 'W1' }])]
      expect(shown.every((item) => item.kind.includes('⟦'))).toBe(true)
      expect(shown[1]?.haystack).toContain(shown[1]?.kind)
    } finally {
      window.prksI18n!.setPreference('en')
    }
    expect(argumentSourcePickerItems([{ id: 'W1', title: 'Work' }])[0]?.pickType).toBe('work')

    window.fetchArguments = vi.fn(async () => [{ id: 'A2', name: 'Other', kind: 'argument' }])
    window.fetchPositions = vi.fn(async () => [])
    window.fetchWorks = vi.fn(async () => [{ id: 'W9', title: 'Cited' }])
    window.prksOpenResearchPicker = vi.fn()
    const editing = detailOwner({ ui: { argumentEditing: true } })
    await browserArgumentIntents(editing, 1).pickTarget('A1', () => {})
    await browserArgumentIntents(editing, 1).pickSource('A1', () => {})
    expect(window.prksOpenResearchPicker).toHaveBeenCalledTimes(2)
    expect(window.fetchWorks).toHaveBeenCalledTimes(1)
  })

  it('starts the Positions catalogue without waiting for Arguments', async () => {
    const open = vi.fn()
    window.prksOpenResearchPicker = open
    let releaseArgs = () => {}
    let positionsStarted = false
    window.fetchArguments = () =>
      new Promise((resolve) => {
        releaseArgs = () => resolve([{ id: 'A2', name: 'Other', kind: 'argument' }])
      })
    window.fetchPositions = () => {
      positionsStarted = true
      return Promise.resolve([{ id: 'P1', name: 'Position' }])
    }
    const pending = browserArgumentIntents(detailOwner({ ui: { argumentEditing: true } }), 1).pickTarget(
      'A1',
      () => {},
    )
    expect(positionsStarted).toBe(true)
    releaseArgs()
    await pending
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('does not open a picker when edit ends before the catalogue resolves', async () => {
    const open = vi.fn()
    window.prksOpenResearchPicker = open
    let releaseArgs = () => {}
    let releaseWorks = () => {}
    window.fetchArguments = () =>
      new Promise((resolve) => {
        releaseArgs = () => resolve([])
      })
    window.fetchPositions = async () => []
    window.fetchWorks = () =>
      new Promise((resolve) => {
        releaseWorks = () => resolve([])
      })

    const cancelled = detailOwner({ ui: { argumentEditing: true } })
    const targetPending = browserArgumentIntents(cancelled, 1).pickTarget('A1', () => {})
    cancelled.ui!.argumentEditing = false
    releaseArgs()
    await targetPending

    const sourceOwner = detailOwner({ ui: { argumentEditing: true } })
    const sourcePending = browserArgumentIntents(sourceOwner, 1).pickSource('A1', () => {})
    sourceOwner.ui!.argumentEditing = false
    releaseWorks()
    await sourcePending

    let current = true
    const left = detailOwner({
      ui: { argumentEditing: true },
      isCurrent: () => current,
    })
    let releaseLeft = () => {}
    window.fetchArguments = () =>
      new Promise((resolve) => {
        releaseLeft = () => resolve([])
      })
    const leftPending = browserArgumentIntents(left, 4).pickTarget('A1', () => {})
    current = false
    releaseLeft()
    await leftPending

    expect(open).not.toHaveBeenCalled()
  })

  it('does not apply a picker choice after the editor closes', async () => {
    const open = vi.fn()
    window.prksOpenResearchPicker = open
    window.fetchArguments = async () => []
    window.fetchPositions = async () => [{ id: 'P1', name: 'Position' }]
    window.fetchWorks = async () => [{ id: 'W1', title: 'Work' }]
    const owner = detailOwner({ ui: { argumentEditing: true } })
    const onTarget = vi.fn()
    await browserArgumentIntents(owner, 1).pickTarget('A1', onTarget)
    owner.ui!.argumentEditing = false
    const targetOpen = open.mock.calls[0]?.[0] as { onPick: (id: string, pickType: string) => void }
    targetOpen.onPick('P1', 'position')
    expect(onTarget).not.toHaveBeenCalled()

    owner.ui!.argumentEditing = true
    const onSource = vi.fn()
    await browserArgumentIntents(owner, 1).pickSource('A1', onSource)
    owner.ui!.argumentEditing = false
    const sourceOpen = open.mock.calls[1]?.[0] as { onPick: (id: string) => void }
    sourceOpen.onPick('W1')
    await Promise.resolve()
    expect(onSource).not.toHaveBeenCalled()
  })

  it('gives a Passage of the chosen Work as a source, with its page', async () => {
    const open = vi.fn()
    window.prksOpenResearchPicker = open
    window.fetchWorks = async () => [{ id: 'W1', title: 'Work' }]
    window.prksReadWorkPassages = async () => ({ value: [{
      id: 'PS-1', work_id: 'W1', asset_id: 'AS-1', source_state: 'current', page_index_start: 3, page_index_end: 4,
      page_label_start: 'iv', page_label_end: 'v', quote: 'The hard problem', capture_method: 'text', title: 'Introduction', revision: 0,
    }] })
    window.prksEffectiveWorkPassages = (rows: unknown) => rows as never
    const onSource = vi.fn()
    const node = document.createElement('div')
    document.body.append(node)
    try {
      await browserArgumentIntents(detailOwner({ ui: { argumentEditing: true } }), 1).pickSource('A1', onSource)
      const close = vi.fn()
      const dispose = open.mock.calls[0]?.[0].mountChoices(node, 'W1', 'work', close)
      node.querySelector('button')!.click()
      await vi.waitFor(() => expect(node.textContent).toContain('The hard problem'))
      const use = [...node.querySelectorAll('button')].find(({ textContent }) => textContent?.includes('Use passage'))
      use!.click()
      await vi.waitFor(() => expect(onSource).toHaveBeenCalled())
      expect(onSource).toHaveBeenCalledWith(
        { work_id: 'W1', work_title: 'Work', pages: 'iv–v', passage_id: 'PS-1', quote: 'The hard problem' })
      expect(close).toHaveBeenCalled()
      dispose()
    } finally {
      node.remove()
      delete window.prksReadWorkPassages
      delete window.prksEffectiveWorkPassages
    }
  })

  it('enters edit with the session prepared on the form it shows', async () => {
    const session = { argument_id: 'A1' }
    const prepare = vi.fn(async () => session)
    window.prksPrepareArgumentEdit = prepare
    window.prksTabContextOwnsEntityRoute = () => true
    const owner = detailOwner()
    const entered = await browserArgumentIntents(owner, 1).enterEdit('A1', draft)
    expect(entered).toBe(session)
    expect(owner.ui?.argumentEditing).toBe(true)
    expect(prepare).toHaveBeenCalledWith('A1', draft)
    browserArgumentIntents(owner, 1).cancelEdit()
    expect(owner.ui?.argumentEditing).toBe(false)
  })

  it('opens the graph on the argument', () => {
    window.prksNavigate = vi.fn()
    browserArgumentIntents(detailOwner(), 1).viewGraph(argument())
    expect(window.prksNavigate).toHaveBeenCalledWith('#/graph?focus=argument%3AA1', { tabId: 'tab-main' })
  })
})
