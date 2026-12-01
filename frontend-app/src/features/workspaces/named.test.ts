import { describe, expect, it, vi } from 'vitest'
import { makeNamedWorkspace, type PersistedWorkspace } from '../../workspace/persisted'
import {
  browserSwitchDeps,
  duplicateName,
  missingSavedViewRoutes,
  namedWorkspaceErrorMessage,
  switchedMessage,
  switchToNamedWorkspace,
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

function deps(overrides: Partial<SwitchDeps> = {}): SwitchDeps & { notices: string[]; applied: PersistedWorkspace[] } {
  const notices: string[] = []
  const applied: PersistedWorkspace[] = []
  return {
    notices,
    applied,
    read: () => makeNamedWorkspace('ws-abcd12', 'Thesis', layout, 1),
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
    const d = deps({ read: () => null, apply })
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
