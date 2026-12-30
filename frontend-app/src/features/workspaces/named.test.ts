import { describe, expect, it, vi } from 'vitest'
import { makeNamedWorkspace, serializePersistedWorkspace, type PersistedWorkspace } from '../../workspace/persisted'
import {
  backToSavedLayout,
  browserSwitchDeps,
  cycleNamedWorkspace,
  cycleShortcutDirection,
  cycleTarget,
  duplicateName,
  missingSavedViewRoutes,
  namedWorkspaceErrorMessage,
  switchedMessage,
  switchToNamedWorkspace,
  type NamedWorkspaceStore,
  type NamedWorkspaceSummary,
  type SwitchDeps,
} from './named'

const layout: PersistedWorkspace = {
  version: 1,
  tabs: [
    { id: 'tab-1', route: '#/folders', title: 'Folders' },
    { id: 'tab-2', route: '#/works/W-1', title: 'Deleted paper' },
    { id: 'tab-3', route: '#/people/P-1', title: 'Adorno' },
  ],
  mainTabId: 'tab-1',
  focusedTabId: 'tab-2',
  secondaryTree: {
    type: 'split',
    axis: 'left-right',
    ratio: 0.5,
    first: { type: 'leaf', tabId: 'tab-2' },
    second: { type: 'leaf', tabId: 'tab-3' },
  },
  mode: 'tiled',
  mainSplitRatio: 0.6,
}

type TestDeps = SwitchDeps & { notices: string[]; applied: PersistedWorkspace[]; active: (string | null)[] }

function deps(overrides: Partial<SwitchDeps> = {}, startActive: string | null = 'ws-before'): TestDeps {
  const notices: string[] = []
  const applied: PersistedWorkspace[] = []
  const active: (string | null)[] = [startActive]
  return {
    notices,
    applied,
    active,
    activeId: () => active[active.length - 1] ?? null,
    changed: () => false,
    setActive: async (id) => {
      active.push(id)
      return true
    },
    read: async () => makeNamedWorkspace('ws-abcd12', 'Thesis', layout, 1),
    settleOwed: async () => true,
    missingRoutes: async () => [],
    apply: async (next) => {
      applied.push(next)
      return true
    },
    notice: (message) => notices.push(message),
    ...overrides,
  }
}

describe('switchToNamedWorkspace', () => {
  it('applies the saved layout and says so', async () => {
    const d = deps()
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'switched', skipped: [] })
    expect(d.applied).toEqual([layout])
    expect(d.notices).toEqual(['Opened workspace “Thesis”.'])
    expect(d.active).toEqual(['ws-before', null, 'ws-abcd12'])
  })

  it('names skipped tabs that were never opened by their route in the active language', async () => {
    // A built-in title reaches the serializer as '' and is not stored.
    const unopened = serializePersistedWorkspace({
      tabs: [
        { id: 'tab-1', route: '#/folders', title: '' },
        { id: 'tab-2', route: '#/works/W-1', title: '' },
        { id: 'tab-3', route: '#/people/P-1', title: '' },
      ],
      mainTabId: 'tab-1',
    })!
    expect(unopened.tabs.some((tab) => 'title' in tab)).toBe(false)
    const read = async () => makeNamedWorkspace('ws-abcd12', 'Thesis', unopened, 1)
    const missingRoutes = async () => ['#/works/W-1', '#/people/P-1']
    expect(await switchToNamedWorkspace('ws-abcd12', deps({ read, missingRoutes }))).toEqual({ status: 'switched', skipped: ['Work', 'Person'] })
    window.prksI18n!.setPreference('en-XA')
    try {
      const pseudo = await switchToNamedWorkspace('ws-abcd12', deps({ read, missingRoutes }))
      expect(pseudo.status === 'switched' && pseudo.skipped.every((label) => label.startsWith('⟦'))).toBe(true)
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  it('names a skipped tab stored with its route title in the active language', async () => {
    const stored = serializePersistedWorkspace({
      tabs: [
        { id: 'tab-1', route: '#/folders', title: '' },
        { id: 'tab-2', route: '#/works/W-1', title: 'Work', titleKind: 'route' },
        { id: 'tab-3', route: '#/works/W-2', title: 'Work' },
      ],
      mainTabId: 'tab-1',
    })!
    const read = async () => makeNamedWorkspace('ws-abcd12', 'Thesis', stored, 1)
    const missingRoutes = async () => ['#/works/W-1', '#/works/W-2']
    window.prksI18n!.setPreference('en-XA')
    try {
      const pseudo = await switchToNamedWorkspace('ws-abcd12', deps({ read, missingRoutes }))
      expect(pseudo.status === 'switched' && pseudo.skipped[0]?.startsWith('⟦')).toBe(true)
      expect(pseudo.status === 'switched' && pseudo.skipped[1]).toBe('Work')
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  it('opens what still exists and reports the tabs it skipped', async () => {
    const d = deps({ missingRoutes: async () => ['#/works/W-1'] })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'switched', skipped: ['Deleted paper'] })
    expect(d.applied[0]?.tabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-3'])
    expect(d.applied[0]?.secondaryTree).toEqual({ type: 'leaf', tabId: 'tab-3' })
    expect(d.notices[0]).toBe('Opened workspace “Thesis”. Skipped 1 tab whose item was deleted: Deleted paper.')
  })

  it('keeps every tab when the existence check fails', async () => {
    const d = deps({ missingRoutes: async () => Promise.reject(new Error('offline')) })
    await switchToNamedWorkspace('ws-abcd12', d)
    expect(d.applied[0]).toEqual(layout)
  })

  it('leaves the current layout alone for an unreadable workspace', async () => {
    const apply = vi.fn(async () => true)
    const d = deps({ read: async () => null, apply })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'unreadable' })
    expect(apply).not.toHaveBeenCalled()
    expect(d.notices[0]).toMatch(/can’t be opened/)
  })

  it('opens nothing when every item was deleted', async () => {
    const apply = vi.fn(async () => true)
    const d = deps({ missingRoutes: async (routes) => routes, apply })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'nothing-left' })
    expect(apply).not.toHaveBeenCalled()
  })

  it('reports nothing when a tab refuses to leave', async () => {
    const d = deps({ apply: async () => false })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(d.notices).toEqual([])
    expect(d.active).toEqual(['ws-before', null, 'ws-before'])
  })

  it('asks to restore only the unlinked workspace when the switch is refused', async () => {
    const calls: [string | null, boolean | undefined][] = []
    const d = deps({
      apply: async () => false,
      setActive: async (id, restore) => {
        calls.push([id, restore])
        return true
      },
    })
    await switchToNamedWorkspace('ws-abcd12', d)
    expect(calls).toEqual([
      [null, undefined],
      ['ws-before', true],
    ])
  })

  it('links the opened workspace without the restore flag', async () => {
    const calls: [string | null, boolean | undefined][] = []
    const d = deps({
      setActive: async (id, restore) => {
        calls.push([id, restore])
        return true
      },
    })
    await switchToNamedWorkspace('ws-abcd12', d)
    expect(calls.at(-1)).toEqual(['ws-abcd12', undefined])
  })

  it('opens nothing while a layout another tab owes cannot be saved', async () => {
    const apply = vi.fn(async () => true)
    const d = deps({ apply, settleOwed: async () => false })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'unsaved' })
    expect(apply).not.toHaveBeenCalled()
    expect(d.notices).toEqual([
      '“Thesis” was not opened: its latest changes could not be saved. The browser’s local storage may be full.',
    ])
    expect(d.active).toEqual(['ws-before'])
  })

  it('reads the workspace after settling a layout still owed to it', async () => {
    const order: string[] = []
    const d = deps({
      settleOwed: async (id) => {
        order.push(`settle ${id}`)
        return true
      },
      read: async () => {
        order.push('read')
        return makeNamedWorkspace('ws-abcd12', 'Thesis', layout, 1)
      },
    })
    await switchToNamedWorkspace('ws-abcd12', d)
    expect(order.slice(0, 2)).toEqual(['settle ws-abcd12', 'read'])
  })

  it('opens nothing while the open workspace holds changes it could not save', async () => {
    const apply = vi.fn(async () => true)
    const d = deps({ apply, setActive: async () => false })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'unsaved' })
    expect(apply).not.toHaveBeenCalled()
    expect(d.notices[0]).toMatch(/could not be saved/)
  })

  it('leaves the open workspace alone when it is opened again', async () => {
    const apply = vi.fn(async () => true)
    const d = deps({ apply }, 'ws-abcd12')
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'already-open' })
    expect(apply).not.toHaveBeenCalled()
    expect(d.active).toEqual(['ws-abcd12'])
    expect(d.notices).toEqual(['Workspace “Thesis” is already open.'])
  })

  it('opens the workspace when its link ends during the already-open check', async () => {
    let reads = 0
    const d: TestDeps = deps({
      read: async (id) => {
        reads += 1
        // The first read finds the workspace archived and restored elsewhere, which ends this page's link.
        if (reads === 1) d.active.push(null)
        return makeNamedWorkspace(id, 'Thesis', layout, 1)
      },
    }, 'ws-abcd12')
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'switched', skipped: [] })
    expect(d.applied).toEqual([layout])
    expect(d.active[d.active.length - 1]).toBe('ws-abcd12')
    expect(d.notices).toEqual(['Opened workspace “Thesis”.'])
  })

  it('lets a later switch win during the already-open check', async () => {
    let release: () => void = () => {}
    const d = deps({
      read: async (id) => {
        if (id === 'ws-abcd12') await new Promise<void>((resolve) => { release = resolve })
        return makeNamedWorkspace(id, id === 'ws-abcd12' ? 'Thesis' : 'B', layout, 1)
      },
    }, 'ws-abcd12')
    const again = switchToNamedWorkspace('ws-abcd12', d)
    const other = switchToNamedWorkspace('ws-bbbbbb', d)
    expect(await other).toEqual({ status: 'switched', skipped: [] })
    release()
    expect(await again).toEqual({ status: 'superseded' })
    expect(d.notices).toEqual(['Opened workspace “B”.'])
  })

  it('keeps the active workspace when nothing is applied', async () => {
    const d = deps({ read: async () => null })
    await switchToNamedWorkspace('ws-abcd12', d)
    expect(d.active).toEqual(['ws-before'])
  })
})

describe('overlapping switches', () => {
  it('lets the later switch win when the earlier probe finishes last', async () => {
    let finishA: (routes: string[]) => void = () => {}
    let probes = 0
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, id === 'ws-aaaaaa' ? 'A' : 'B', layout, 1),
      missingRoutes: async () => {
        probes += 1
        return probes === 1 ? new Promise<string[]>((resolve) => { finishA = resolve }) : []
      },
    })
    const a = switchToNamedWorkspace('ws-aaaaaa', d)
    await vi.waitFor(() => expect(probes).toBe(1))
    const b = switchToNamedWorkspace('ws-bbbbbb', d)
    expect(await b).toEqual({ status: 'switched', skipped: [] })
    finishA([])
    expect(await a).toEqual({ status: 'superseded' })
    expect(d.applied).toHaveLength(1)
    expect(d.notices).toEqual(['Opened workspace “B”.'])
  })

  it('gives the layout a fence that a later switch closes', async () => {
    let fence: () => boolean = () => true
    let release: (ok: boolean) => void = () => {}
    let applies = 0
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, id === 'ws-aaaaaa' ? 'A' : 'B', layout, 1),
      apply: async (_next, _current, _committed, owned) => {
        applies += 1
        if (applies > 1) return true
        fence = owned
        return new Promise<boolean>((resolve) => { release = resolve })
      },
    })
    const a = switchToNamedWorkspace('ws-aaaaaa', d)
    await vi.waitFor(() => expect(applies).toBe(1))
    expect(fence()).toBe(true)
    const b = switchToNamedWorkspace('ws-bbbbbb', d)
    expect(fence()).toBe(false)
    release(false)
    expect(await a).toEqual({ status: 'superseded' })
    expect(await b).toEqual({ status: 'switched', skipped: [] })
  })

  it('drops a pending switch when the open workspace is chosen again', async () => {
    let finishB: (routes: string[]) => void = () => {}
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, id === 'ws-aaaaaa' ? 'A' : 'B', layout, 1),
      missingRoutes: () => new Promise<string[]>((resolve) => { finishB = resolve }),
    }, 'ws-aaaaaa')
    const b = switchToNamedWorkspace('ws-bbbbbb', d)
    expect(await switchToNamedWorkspace('ws-aaaaaa', d)).toEqual({ status: 'already-open' })
    finishB([])
    expect(await b).toEqual({ status: 'superseded' })
    expect(d.applied).toEqual([])
    expect(d.active).toEqual(['ws-aaaaaa'])
  })

  it('applies nothing when the target becomes the open workspace during the check', async () => {
    let finish: (routes: string[]) => void = () => {}
    let probing = false
    const d = deps({
      missingRoutes: () =>
        new Promise<string[]>((resolve) => {
          probing = true
          finish = resolve
        }),
    })
    const pending = switchToNamedWorkspace('ws-abcd12', d)
    await vi.waitFor(() => expect(probing).toBe(true))
    d.active.push('ws-abcd12')
    finish([])
    expect(await pending).toEqual({ status: 'already-open' })
    expect(d.applied).toEqual([])
    expect(d.active).toEqual(['ws-before', 'ws-abcd12'])
  })

  it('checks and applies the layout saved during the check', async () => {
    const updated: PersistedWorkspace = { ...layout, tabs: [layout.tabs[0]!], focusedTabId: 'tab-1', secondaryTree: null, mode: 'stacked' }
    let saved = layout
    let probes = 0
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, 'Thesis', saved, 1),
      missingRoutes: async () => {
        probes += 1
        if (probes === 1) saved = updated
        return []
      },
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'switched', skipped: [] })
    expect(probes).toBe(2)
    expect(d.applied).toEqual([updated])
  })

  it('gives up on a workspace that changes during every check', async () => {
    let saves = 0
    const apply = vi.fn(async () => true)
    const d = deps({
      apply,
      read: async (id) => makeNamedWorkspace(id, 'Thesis', { ...layout, mainSplitRatio: (saves += 1) / 100 }, 1),
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(apply).not.toHaveBeenCalled()
    expect(d.notices).toEqual(['Workspace “Thesis” was not opened: it kept changing. Try again.'])
  })

  it('changes no link for a switch overtaken as its record check returns', async () => {
    let readsA = 0
    let b: Promise<unknown> = Promise.resolve()
    const d = deps({
      read: async (id) => {
        if (id === 'ws-bbbbbb') return null
        readsA += 1
        if (readsA === 2) b = switchToNamedWorkspace('ws-bbbbbb', d)
        return makeNamedWorkspace(id, 'A', layout, 1)
      },
    })
    expect(await switchToNamedWorkspace('ws-aaaaaa', d)).toEqual({ status: 'superseded' })
    expect(await b).toEqual({ status: 'unreadable' })
    expect(d.active).toEqual(['ws-before'])
    expect(d.applied).toEqual([])
  })

  it('cycles on from a switch that has not finished', async () => {
    const store = { list: () => ['ws-aaaaaa', 'ws-bbbbbb', 'ws-cccccc'].map((id) => summary(id)) } as unknown as NamedWorkspaceStore
    const probes: ((routes: string[]) => void)[] = []
    const d = deps(
      {
        read: async (id) => makeNamedWorkspace(id, id, layout, 1),
        missingRoutes: () => new Promise<string[]>((resolve) => probes.push(resolve)),
      },
      'ws-aaaaaa',
    )
    const first = cycleNamedWorkspace(1, store, d)
    await vi.waitFor(() => expect(probes).toHaveLength(1))
    const second = cycleNamedWorkspace(1, store, d)
    await vi.waitFor(() => expect(probes).toHaveLength(2))
    probes.forEach((resolve) => resolve([]))
    expect(await first).toEqual({ status: 'superseded' })
    expect(await second).toEqual({ status: 'switched', skipped: [] })
    expect(d.activeId()).toBe('ws-cccccc')
  })

  it('opens nothing archived during the check', async () => {
    let archived = false
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, 'Thesis', layout, 1, { archived }),
      missingRoutes: async () => {
        archived = true
        return []
      },
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(d.applied).toEqual([])
    expect(d.notices).toEqual(['Workspace “Thesis” is archived. Restore it to open it.'])
  })

  it('commits nothing when another tab saves the workspace during the leave prompt', async () => {
    let saved = layout
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, 'Thesis', saved, 1),
      apply: async (_next, current) => {
        saved = { ...layout, mainSplitRatio: 0.3 }
        return current()
      },
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(d.active).toEqual(['ws-before', null, 'ws-before'])
    expect(d.notices).toEqual(['Workspace “Thesis” changed in another tab while it was opening. Open it again.'])
  })

  it('reports no success for a switch overtaken while its tabs were leaving', async () => {
    let leave: (ok: boolean) => void = () => {}
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, id === 'ws-aaaaaa' ? 'A' : 'B', layout, 1),
      apply: async (next) => {
        d.applied.push(next)
        return d.applied.length === 1 ? new Promise<boolean>((resolve) => { leave = resolve }) : true
      },
    })
    const a = switchToNamedWorkspace('ws-aaaaaa', d)
    await vi.waitFor(() => expect(d.applied).toHaveLength(1))
    const b = switchToNamedWorkspace('ws-bbbbbb', d)
    leave(true)
    expect(await a).toEqual({ status: 'superseded' })
    expect(await b).toEqual({ status: 'switched', skipped: [] })
    expect(d.notices).toEqual(['Opened workspace “B”.'])
  })
})

describe('a change owed to the workspace while it opens', () => {
  function leaving(d: () => TestDeps): SwitchDeps['apply'] {
    return async (next, committable) => {
      if (!(await committable())) return false
      d().applied.push(next)
      return true
    }
  }

  it('opens nothing while a change another tab made during the leave check cannot be saved', async () => {
    let owing = false
    const d: TestDeps = deps({
      settleOwed: async () => !owing,
      missingRoutes: async () => {
        owing = true
        return []
      },
      apply: leaving(() => d),
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(d.applied).toEqual([])
    expect(d.notices).toEqual([
      '“Thesis” was not opened: its latest changes could not be saved. The browser’s local storage may be full.',
    ])
    expect(d.activeId()).toBe('ws-before')
  })

  it('opens nothing when settling at commit writes a newer layout', async () => {
    let settled = false
    let started = false
    const newer: PersistedWorkspace = { ...layout, mode: 'stacked', secondaryTree: null }
    const d: TestDeps = deps({
      read: async (id) => makeNamedWorkspace(id, 'Thesis', settled ? newer : layout, settled ? 2 : 1),
      settleOwed: async () => {
        if (started) settled = true
        return true
      },
      missingRoutes: async () => {
        started = true
        return []
      },
      apply: leaving(() => d),
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(d.applied).toEqual([])
    expect(d.notices).toEqual(['Workspace “Thesis” changed in another tab while it was opening. Open it again.'])
  })

  it('links with the revision of the last read that held the opened layout', async () => {
    let reads = 0
    const checked: unknown[] = []
    const d: TestDeps = deps({
      read: async (id) => ({ ...makeNamedWorkspace(id, 'Thesis', layout, 1), revision: (reads += 1) }),
      setActive: async (id, _restore, revision) => {
        d.active.push(id)
        checked.push(revision)
        return true
      },
      apply: leaving(() => d),
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'switched', skipped: [] })
    expect(checked.at(-1)).toEqual({ revision: reads, archives: 0 })
  })
})

describe('an open that cannot link the workspace', () => {
  it('opens the layout and says later changes will not be saved to it', async () => {
    const d = deps({
      setActive: async (id) => {
        d.active.push(id)
        return id === null
      },
      apply: async (next, _committable, committed) => {
        d.applied.push(next)
        committed()
        return true
      },
    })
    expect(await switchToNamedWorkspace('ws-abcd12', d)).toEqual({ status: 'switched', skipped: [] })
    expect(d.notices).toEqual([
      'Opened the layout of “Thesis”, but later changes will not be saved to it: it was archived, deleted or could not be read. Open it again.',
    ])
  })
})

describe('a switch overtaken while it settles owed changes', () => {
  it('fails without touching the link the later switch owns', async () => {
    let settle: (ok: boolean) => void = () => {}
    let leave: (ok: boolean) => void = () => {}
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, id === 'ws-bbbbbb' ? 'B' : 'C', layout, 1),
      settleOwed: (id) => (id === 'ws-bbbbbb' ? new Promise<boolean>((resolve) => { settle = resolve }) : Promise.resolve(true)),
      apply: () => new Promise<boolean>((resolve) => { leave = resolve }),
    }, 'ws-aaaaaa')
    const b = switchToNamedWorkspace('ws-bbbbbb', d)
    const c = switchToNamedWorkspace('ws-cccccc', d)
    await vi.waitFor(() => expect(d.activeId()).toBeNull())
    settle(false)
    expect(await b).toEqual({ status: 'superseded' })
    expect(d.activeId()).toBeNull()
    leave(true)
    expect(await c).toEqual({ status: 'switched', skipped: [] })
    expect(d.activeId()).toBe('ws-cccccc')
    expect(d.notices).toEqual(['Opened workspace “C”.'])
  })
})

describe('a switch overtaken by one that opens nothing', () => {
  it('commits nothing once its tabs agree to leave', async () => {
    let leave: () => void = () => {}
    let leaveStarted = false
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, id === 'ws-aaaaaa' ? 'A' : 'B', layout, 1),
      missingRoutes: async (routes) => (leaveStarted ? routes : []),
      apply: async (next, current) => {
        await new Promise<void>((resolve) => { leave = resolve; leaveStarted = true })
        if (!(await current())) return false
        d.applied.push(next)
        return true
      },
    })
    const a = switchToNamedWorkspace('ws-aaaaaa', d)
    await vi.waitFor(() => expect(leaveStarted).toBe(true))
    expect(await switchToNamedWorkspace('ws-bbbbbb', d)).toEqual({ status: 'nothing-left' })
    leave()
    expect(await a).toEqual({ status: 'superseded' })
    expect(d.applied).toEqual([])
    expect(d.activeId()).toBe('ws-before')
  })

  it('keeps a committed workspace active while its routes still render', async () => {
    let rendered: (ok: boolean) => void = () => {}
    const d = deps({
      read: async (id) => (id === 'ws-bbbbbb' ? makeNamedWorkspace(id, 'B', layout, 1) : makeNamedWorkspace(id, 'C', layout, 1)),
      missingRoutes: async (routes) => (d.activeId() === 'ws-bbbbbb' ? routes : []),
      apply: (_next, _current, committed) => {
        committed()
        return new Promise<boolean>((resolve) => { rendered = resolve })
      },
    }, 'ws-aaaaaa')
    const b = switchToNamedWorkspace('ws-bbbbbb', d)
    await vi.waitFor(() => expect(d.activeId()).toBe('ws-bbbbbb'))
    expect(await switchToNamedWorkspace('ws-cccccc', d)).toEqual({ status: 'nothing-left' })
    rendered(true)
    expect(await b).toEqual({ status: 'superseded' })
    expect(d.active).toEqual(['ws-aaaaaa', null, 'ws-bbbbbb'])
  })

  it('relinks the previous workspace when the later switch is unreadable', async () => {
    let leave: (ok: boolean) => void = () => {}
    const d = deps({
      read: async (id) => (id === 'ws-aaaaaa' ? makeNamedWorkspace(id, 'A', layout, 1) : null),
      apply: () => new Promise<boolean>((resolve) => { leave = resolve }),
    })
    const a = switchToNamedWorkspace('ws-aaaaaa', d)
    await vi.waitFor(() => expect(d.activeId()).toBeNull())
    expect(await switchToNamedWorkspace('ws-bbbbbb', d)).toEqual({ status: 'unreadable' })
    leave(false)
    expect(await a).toEqual({ status: 'superseded' })
    expect(d.activeId()).toBe('ws-before')
    expect(await switchToNamedWorkspace('ws-aaaaaa', deps({ apply: async () => false }, 'ws-other'))).toEqual({
      status: 'cancelled',
    })
  })
})

describe('missingSavedViewRoutes', () => {
  it('reports Saved Views the server no longer has', async () => {
    const get = vi.fn(async (viewId: string) => {
      if (viewId === 'SV-ERR') throw new Error('offline')
      return viewId === 'SV-GONE' ? null : { id: viewId }
    })
    const routes = ['#/views/SV-GONE', '#/views/SV-LIVE', '#/views/SV-ERR', '#/works/W-1']
    expect(await missingSavedViewRoutes(routes, get)).toEqual(['#/views/SV-GONE'])
    expect(get.mock.calls.map(([viewId]) => viewId)).toEqual(['SV-GONE', 'SV-LIVE', 'SV-ERR'])
  })

  it('flushes pending changes before reading the workspace to open', async () => {
    const calls: string[] = []
    window.prksFlushWorkspacePersistence = async () => {
      calls.push('flush')
      return true
    }
    window.prksReadNamedWorkspace = async () => {
      calls.push('read')
      return null
    }
    try {
      await browserSwitchDeps().read('ws-abcd12')
      expect(calls).toEqual(['flush', 'read'])
    } finally {
      delete window.prksFlushWorkspacePersistence
      delete window.prksReadNamedWorkspace
    }
  })

  it('joins deleted Saved Views to the other deleted records', async () => {
    window.prksWorkspaceMissingRoutes = async () => ['#/works/W-1']
    try {
      const deps = browserSwitchDeps(async () => null)
      expect(await deps.missingRoutes(['#/works/W-1', '#/views/SV-GONE'])).toEqual(['#/works/W-1', '#/views/SV-GONE'])
    } finally {
      delete window.prksWorkspaceMissingRoutes
    }
  })
})

describe('named workspace copy', () => {
  it('suggests a free duplicate name', () => {
    expect(duplicateName('Thesis', ['Thesis'])).toBe('Thesis copy')
    expect(duplicateName('Thesis', ['Thesis', 'thesis COPY', 'Thesis copy 2'])).toBe('Thesis copy 3')
  })

  it('suggests free English copy names when a cached runtime lacks the copy messages', () => {
    const runtime = window.prksI18n!
    const real = runtime.t.bind(runtime)
    const spy = vi.spyOn(runtime, 't').mockImplementation((key, params) => (key.startsWith('workspaces.copySuffix') ? key : real(key, params)))
    try {
      const taken = ['Library', 'Libraryworkspaces.copySuffix', 'Libraryworkspaces.copySuffixN']
      const made: string[] = []
      for (let i = 0; i < 3; i += 1) {
        const name = duplicateName('Library', taken)
        taken.push(name)
        made.push(name)
      }
      expect(made).toEqual(['Library copy', 'Library copy 2', 'Library copy 3'])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the copy suffix within the name limit', () => {
    const long = 'x'.repeat(80)
    expect(duplicateName(long, [long])).toBe(`${'x'.repeat(75)} copy`)
    expect(duplicateName(long, [long, `${'x'.repeat(75)} copy`])).toBe(`${'x'.repeat(73)} copy 2`)
  })

  it('pluralizes skipped tabs', () => {
    expect(switchedMessage('A', ['x', 'y'])).toBe('Opened workspace “A”. Skipped 2 tabs whose items were deleted: x, y.')
  })

  it('names the conflicting workspace', () => {
    expect(namedWorkspaceErrorMessage('name_taken', '  Thesis ')).toBe(
      'A workspace named “Thesis” already exists. Choose another name.',
    )
  })
})

function summary(id: string, extra: Partial<NamedWorkspaceSummary> = {}): NamedWorkspaceSummary {
  return { id, name: id, savedAt: 1, archived: false, active: false, locked: false, changed: false, layout, ...extra }
}

describe('backToSavedLayout', () => {
  const other: PersistedWorkspace = { ...layout, tabs: layout.tabs.map((tab, i) => (i ? tab : { ...tab, route: '#/people' })) }

  it('opens the layout that the workspace started from, without the deleted records', async () => {
    const d = deps({
      read: async (id) => makeNamedWorkspace(id, 'Thesis', other, 1, { start: layout }),
      missingRoutes: async () => ['#/works/W-1'],
    }, 'ws-abcd12')
    expect(await backToSavedLayout('ws-abcd12', d)).toEqual({ status: 'switched', skipped: ['Deleted paper'] })
    expect(d.applied.map(({ tabs }) => tabs.map(({ route }) => route))).toEqual([['#/folders', '#/people/P-1']])
    expect(d.notices).toEqual(['Back to the saved layout of “Thesis”. Skipped 1 tab whose item was deleted: Deleted paper.'])
    expect(d.active).toEqual(['ws-abcd12', null, 'ws-abcd12'])
  })

  it('opens the one layout of a locked workspace, and nothing for one that is not open', async () => {
    const d = deps({ read: async (id) => makeNamedWorkspace(id, 'Thesis', layout, 1, { locked: true }) }, 'ws-abcd12')
    await backToSavedLayout('ws-abcd12', d)
    expect(d.applied).toEqual([layout])
    expect(await backToSavedLayout('ws-zzzzzz', d)).toEqual({ status: 'superseded' })
    expect(d.applied).toHaveLength(1)
  })

  it('puts the panes of a locked workspace back when it is opened again, and leaves unchanged ones', async () => {
    const read = async (id: string) => makeNamedWorkspace(id, 'Thesis', layout, 1, { locked: true })
    const changed = deps({ read, changed: (id) => id === 'ws-abcd12' }, 'ws-abcd12')
    expect(await switchToNamedWorkspace('ws-abcd12', changed)).toEqual({ status: 'switched', skipped: [] })
    expect(changed.applied).toEqual([layout])
    expect(changed.notices).toEqual(['Back to the saved layout of “Thesis”.'])
    const same = deps({ read }, 'ws-abcd12')
    expect(await switchToNamedWorkspace('ws-abcd12', same)).toEqual({ status: 'already-open' })
    expect(same.applied).toEqual([])
  })

  it.each([
    ['opened the workspace again', {}],
    ['locked it', { locked: true }],
  ])('does not go back to a layout that is no longer offered: another tab %s', async (_what, extra) => {
    let stored = makeNamedWorkspace('ws-abcd12', 'Thesis', other, 1, { start: layout })
    const applied: PersistedWorkspace[] = []
    const d = deps({
      read: async () => stored,
      apply: async (next, current) => {
        stored = makeNamedWorkspace('ws-abcd12', 'Thesis', other, 1, extra)
        if (!(await current())) return false
        applied.push(next)
        return true
      },
    }, 'ws-abcd12')
    expect(await backToSavedLayout('ws-abcd12', d)).toEqual({ status: 'cancelled' })
    expect(applied).toEqual([])
    expect(d.notices).toEqual(['Workspace “Thesis” changed in another tab while it was opening. Open it again.'])
  })
})

describe('cycling saved workspaces', () => {
  const items = [summary('ws-aaaaaa'), summary('ws-bbbbbb', { archived: true }), summary('ws-cccccc'), summary('ws-dddddd')]

  it('moves through active workspaces in list order and wraps', () => {
    expect(cycleTarget(items, 'ws-aaaaaa', 1)?.id).toBe('ws-cccccc')
    expect(cycleTarget(items, 'ws-dddddd', 1)?.id).toBe('ws-aaaaaa')
    expect(cycleTarget(items, 'ws-aaaaaa', -1)?.id).toBe('ws-dddddd')
  })

  it('starts at an end when no workspace is active', () => {
    expect(cycleTarget(items, null, 1)?.id).toBe('ws-aaaaaa')
    expect(cycleTarget(items, 'ws-bbbbbb', -1)?.id).toBe('ws-dddddd')
  })

  it('has nowhere to go with one or no workspace', () => {
    expect(cycleTarget([summary('ws-aaaaaa')], 'ws-aaaaaa', 1)).toBeNull()
    expect(cycleTarget([summary('ws-bbbbbb', { archived: true })], null, 1)).toBeNull()
  })

  it('reads Ctrl or Cmd with Alt and a bracket key', () => {
    const key = (init: KeyboardEventInit) => cycleShortcutDirection(new KeyboardEvent('keydown', init))
    expect(key({ code: 'BracketRight', ctrlKey: true, altKey: true })).toBe(1)
    expect(key({ code: 'BracketLeft', metaKey: true, altKey: true })).toBe(-1)
    expect(key({ code: 'BracketRight', ctrlKey: true })).toBe(0)
    expect(key({ code: 'BracketRight', ctrlKey: true, altKey: true, shiftKey: true })).toBe(0)
    expect(key({ code: 'KeyK', ctrlKey: true, altKey: true })).toBe(0)
  })

  it('switches to the target or says why it cannot', async () => {
    const store = { list: () => items } as unknown as NamedWorkspaceStore
    const d = deps({ read: async (id) => makeNamedWorkspace(id, id, layout, 1) }, 'ws-cccccc')
    expect(await cycleNamedWorkspace(1, store, d)).toEqual({ status: 'switched', skipped: [] })
    expect(d.activeId()).toBe('ws-dddddd')
    const empty = deps()
    expect(await cycleNamedWorkspace(1, { list: () => [] } as unknown as NamedWorkspaceStore, empty)).toBeNull()
    expect(empty.notices).toEqual(['No saved workspaces yet.'])
    const single = deps({}, 'ws-aaaaaa')
    expect(await cycleNamedWorkspace(-1, { list: () => [summary('ws-aaaaaa')] } as unknown as NamedWorkspaceStore, single)).toBeNull()
    expect(single.notices).toEqual(['No other saved workspace to switch to.'])
    const archivedOnly = deps({}, null)
    const archivedStore = { list: () => [summary('ws-bbbbbb', { archived: true })] } as unknown as NamedWorkspaceStore
    expect(await cycleNamedWorkspace(1, archivedStore, archivedOnly)).toBeNull()
    expect(archivedOnly.notices).toEqual(['Every saved workspace is archived. Restore one to switch to it.'])
  })
})
