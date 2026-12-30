import { describe, expect, it } from 'vitest'
import {
  makeNamedWorkspace,
  normalizeWorkspaceName,
  parseNamedWorkspace,
  parsePersistedWorkspace,
  serializePersistedWorkspace,
  withoutPersistedTabs,
  type PersistedWorkspace,
} from './persisted'

function stored(): Record<string, unknown> {
  return {
    version: 1,
    tabs: [
      { id: 'tab-1', route: '#/folders', title: 'Folders', icon: 'folder', color: 'green' },
      { id: 'tab-2', route: '#/works/W-1', title: 'Paper' },
      { id: 'tab-3', route: '#/people/P-1' },
      { id: 'tab-4', route: '#/recent' },
    ],
    mainTabId: 'tab-1',
    focusedTabId: 'tab-3',
    secondaryTree: {
      type: 'split',
      axis: 'top-bottom',
      ratio: 0.4,
      first: { type: 'leaf', tabId: 'tab-2' },
      second: { type: 'leaf', tabId: 'tab-3' },
    },
    mode: 'tiled',
    mainSplitRatio: 0.6,
  }
}

function parsed(raw: unknown = stored()): PersistedWorkspace {
  const result = parsePersistedWorkspace(raw)
  if (!result.ok) throw new Error(result.reason)
  return result.value
}

describe('parsePersistedWorkspace', () => {
  it('reads tabs, the split tree, ratios, mode and the focused pane', () => {
    const layout = parsed()
    expect(layout.tabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-2', 'tab-3', 'tab-4'])
    expect(layout.tabs[0]).toEqual({ id: 'tab-1', route: '#/folders', title: 'Folders', icon: 'folder', color: 'green' })
    expect(layout.mainTabId).toBe('tab-1')
    expect(layout.focusedTabId).toBe('tab-3')
    expect(layout.mode).toBe('tiled')
    expect(layout.mainSplitRatio).toBe(0.6)
    expect(layout.secondaryTree).toEqual(stored().secondaryTree)
  })

  it('refuses a deeply nested value without overflowing the stack', () => {
    let deep: Record<string, unknown> = { type: 'leaf', tabId: 'tab-2' }
    for (let i = 0; i < 100_000; i += 1) deep = { type: 'split', axis: 'left-right', ratio: 0.5, first: deep, second: { type: 'leaf', tabId: 'tab-3' } }
    expect(parsePersistedWorkspace({ ...stored(), secondaryTree: deep })).toEqual({ ok: false, reason: 'malformed' })
  })

  it('accepts a layout without a focused pane', () => {
    const raw = stored()
    delete raw.focusedTabId
    expect(parsed(raw).focusedTabId).toBeUndefined()
  })

  it('focuses Main when the stored focus is not visible', () => {
    expect(parsed({ ...stored(), focusedTabId: 'tab-4' }).focusedTabId).toBeUndefined()
    expect(parsed({ ...stored(), mode: 'stacked' }).focusedTabId).toBeUndefined()
  })

  it.each([
    ['null', null],
    ['a string', '{"version":1}'],
    ['an array', [stored()]],
    ['no version', { ...stored(), version: undefined }],
    ['a string version', { ...stored(), version: '1' }],
  ])('refuses %s as malformed', (_label, raw) => {
    expect(parsePersistedWorkspace(raw)).toEqual({ ok: false, reason: 'malformed' })
  })

  it('reports an unknown version separately', () => {
    expect(parsePersistedWorkspace({ ...stored(), version: 2 })).toEqual({ ok: false, reason: 'unknown-version' })
    expect(parsePersistedWorkspace({ ...stored(), version: 0 })).toEqual({ ok: false, reason: 'unknown-version' })
  })

  it.each(['tabs', 'mainTabId', 'mode', 'mainSplitRatio'])('refuses a layout missing %s', (field) => {
    const raw = stored()
    delete raw[field]
    expect(parsePersistedWorkspace(raw)).toEqual({ ok: false, reason: 'malformed' })
  })

  it.each([
    ['no tabs', { tabs: [] }],
    ['a Main that is not a tab', { mainTabId: 'tab-9' }],
    ['a duplicate tab id', { tabs: [{ id: 'tab-1', route: '#/folders' }, { id: 'tab-1', route: '#/recent' }] }],
    ['a route that is not a hash', { tabs: [{ id: 'tab-1', route: '/folders' }] }],
    ['tiled without a tree', { secondaryTree: null }],
    ['Main inside the tree', { secondaryTree: { type: 'leaf', tabId: 'tab-1' } }],
    ['a leaf that is not a tab', { secondaryTree: { type: 'leaf', tabId: 'tab-9' } }],
    ['a ratio above one', { mainSplitRatio: 1.5 }],
    ['an unknown axis', { secondaryTree: { ...(stored().secondaryTree as object), axis: 'diagonal' } }],
    ['an inherited property name as axis', { secondaryTree: { ...(stored().secondaryTree as object), axis: 'constructor' } }],
    ['a non-string axis', { secondaryTree: { ...(stored().secondaryTree as object), axis: ['top-bottom'] } }],
    ['a focus that is not a tab', { focusedTabId: 'tab-9' }],
    ['runtime state', { tabs: [{ id: 'tab-1', route: '#/folders', history: ['#/folders'] }] }],
  ])('refuses %s', (_label, patch) => {
    const raw = { ...stored(), mainTabId: 'tab-1', ...patch }
    expect(parsePersistedWorkspace(raw)).toEqual({ ok: false, reason: 'malformed' })
  })

  it('applies the route checks it is given', () => {
    expect(parsePersistedWorkspace(stored(), { routeKnown: (hash) => hash !== '#/recent' }).ok).toBe(false)
    expect(parsePersistedWorkspace(stored(), { routeSupportsTile: (hash) => !hash.startsWith('#/people') }).ok).toBe(false)
    expect(parsePersistedWorkspace(stored(), { routeKnown: () => true, routeSupportsTile: () => true }).ok).toBe(true)
  })

  it('refuses more Secondary leaves than the pane cap', () => {
    const raw = {
      ...stored(),
      focusedTabId: undefined,
      tabs: ['1', '2', '3', '4', '5'].map((n) => ({ id: `tab-${n}`, route: `#/works/W-${n}` })),
      secondaryTree: {
        type: 'split',
        axis: 'left-right',
        ratio: 0.5,
        first: { type: 'leaf', tabId: 'tab-2' },
        second: {
          type: 'split',
          axis: 'left-right',
          ratio: 0.5,
          first: { type: 'leaf', tabId: 'tab-3' },
          second: {
            type: 'split',
            axis: 'left-right',
            ratio: 0.5,
            first: { type: 'leaf', tabId: 'tab-4' },
            second: { type: 'leaf', tabId: 'tab-5' },
          },
        },
      },
    }
    delete raw.focusedTabId
    expect(parsePersistedWorkspace(raw).ok).toBe(false)
  })
})

describe('stored title kind', () => {
  it('keeps a resolved built-in title with its kind', () => {
    const out = serializePersistedWorkspace({
      tabs: [
        { id: 'tab-1', route: '#/people/groups', title: 'Groups', titleKind: 'route' },
        { id: 'tab-2', route: '#/tags', title: '', titleKind: 'loading' },
        { id: 'tab-3', route: '#/works/W-1', title: 'Paper' },
      ],
      mainTabId: 'tab-1',
    })!
    expect(out.tabs).toEqual([
      { id: 'tab-1', route: '#/people/groups', title: 'Groups', titleKind: 'route' },
      { id: 'tab-2', route: '#/tags' },
      { id: 'tab-3', route: '#/works/W-1', title: 'Paper' },
    ])
    expect(parsed(JSON.parse(JSON.stringify(out)))).toEqual(out)
  })

  it('refuses an unknown title kind', () => {
    const raw = stored()
    ;(raw.tabs as Record<string, unknown>[])[3] = { id: 'tab-4', route: '#/recent', titleKind: 'other' }
    expect(parsePersistedWorkspace(raw)).toEqual({ ok: false, reason: 'malformed' })
  })
})

describe('serializePersistedWorkspace', () => {
  it('round-trips a live snapshot and drops runtime fields', () => {
    const live = {
      version: 1,
      mode: 'tiled',
      mainTabId: 'tab-1',
      focusedTabId: 'tab-2',
      mainSplitRatio: 0.5,
      tabs: [
        { id: 'tab-1', route: '#/folders', title: 'Folders', icon: 'folder', history: ['#/folders'], historyIndex: 0, titleRouteGen: 4 },
        { id: 'tab-2', route: '#/works/W-1', title: 'Paper', icon: 'file-text', history: [], historyIndex: 0 },
      ],
      secondaryTree: { type: 'leaf', tabId: 'tab-2' },
    }
    const out = serializePersistedWorkspace(live)
    expect(out).toEqual({
      version: 1,
      tabs: [
        { id: 'tab-1', route: '#/folders', title: 'Folders', icon: 'folder' },
        { id: 'tab-2', route: '#/works/W-1', title: 'Paper', icon: 'file-text' },
      ],
      mainTabId: 'tab-1',
      focusedTabId: 'tab-2',
      secondaryTree: { type: 'leaf', tabId: 'tab-2' },
      mode: 'tiled',
      mainSplitRatio: 0.5,
    })
    expect(parsed(JSON.parse(JSON.stringify(out)))).toEqual(out)
  })

  it('stores split nodes without their runtime ids', () => {
    const out = serializePersistedWorkspace({
      ...stored(),
      secondaryTree: { ...(stored().secondaryTree as object), id: 'split-7' },
    })
    expect(JSON.stringify(out)).not.toContain('split-7')
  })

  it('returns null for a state it cannot store', () => {
    expect(serializePersistedWorkspace(null)).toBeNull()
    expect(serializePersistedWorkspace({ tabs: [], mainTabId: 'tab-1' })).toBeNull()
    expect(serializePersistedWorkspace({ tabs: [{ id: 'tab-1', route: 'nope' }], mainTabId: 'tab-1' })).toBeNull()
  })
})

describe('withoutPersistedTabs', () => {
  it('drops a Secondary leaf and collapses its split', () => {
    const out = withoutPersistedTabs(parsed(), new Set(['tab-2']))
    expect(out?.tabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-3', 'tab-4'])
    expect(out?.secondaryTree).toEqual({ type: 'leaf', tabId: 'tab-3' })
    expect(out?.focusedTabId).toBe('tab-3')
    expect(out?.mode).toBe('tiled')
  })

  it('promotes the first surviving leaf when Main is dropped', () => {
    const out = withoutPersistedTabs(parsed(), new Set(['tab-1']))
    expect(out?.mainTabId).toBe('tab-2')
    expect(out?.secondaryTree).toEqual({ type: 'leaf', tabId: 'tab-3' })
  })

  it('returns to stacked when no leaf survives', () => {
    const out = withoutPersistedTabs(parsed(), new Set(['tab-2', 'tab-3']))
    expect(out?.secondaryTree).toBeNull()
    expect(out?.mode).toBe('stacked')
    expect(out?.focusedTabId).toBeUndefined()
    expect(parsePersistedWorkspace(out).ok).toBe(true)
  })

  it('returns null when every tab is dropped', () => {
    expect(withoutPersistedTabs(parsed(), new Set(['tab-1', 'tab-2', 'tab-3', 'tab-4']))).toBeNull()
  })
})

describe('named workspaces', () => {
  it('normalizes names', () => {
    expect(normalizeWorkspaceName('  Thesis \n chapter\t3 ')).toBe('Thesis chapter 3')
    expect(normalizeWorkspaceName('   ')).toBe('')
    expect(normalizeWorkspaceName(7)).toBe('')
    expect(normalizeWorkspaceName('x'.repeat(200))).toHaveLength(80)
  })

  it('round-trips a record', () => {
    const record = makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1700000000000)
    const result = parseNamedWorkspace(JSON.parse(JSON.stringify(record)))
    expect(result).toEqual({ ok: true, value: record })
  })

  it('round-trips an archived record and omits the flag when active', () => {
    const archived = makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1, { archived: true })
    expect(archived.archived).toBe(true)
    expect(parseNamedWorkspace(JSON.parse(JSON.stringify(archived)))).toEqual({ ok: true, value: archived })
    expect('archived' in makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1)).toBe(false)
  })

  it('round-trips the archive count and omits it at zero', () => {
    const counted = makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1, { archives: 2 })
    expect(JSON.parse(JSON.stringify(counted)).archives).toBe(2)
    expect(parseNamedWorkspace(JSON.parse(JSON.stringify(counted)))).toEqual({ ok: true, value: counted })
    expect('archives' in makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1)).toBe(false)
  })

  it('round-trips a locked record and the layout it started from, unless the panes are the same', () => {
    const start = { ...parsed(), mainSplitRatio: 0.2 }
    const record = makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1, { locked: true, start })
    expect(record).toMatchObject({ locked: true, start: { mainSplitRatio: 0.2 } })
    expect(parseNamedWorkspace(JSON.parse(JSON.stringify(record)))).toEqual({ ok: true, value: record })
    const renamed = { ...parsed(), tabs: parsed().tabs.map((tab) => ({ ...tab, title: 'Another title' })) }
    expect('start' in makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1, { start: renamed })).toBe(false)
  })

  it.each([
    ['a bad id', { id: 'nope' }],
    ['an empty name', { name: '  ' }],
    ['an unnormalized name', { name: ' Thesis' }],
    ['a missing time', { savedAt: undefined }],
    ['a time past the last valid date', { savedAt: Number.MAX_SAFE_INTEGER }],
    ['a missing workspace', { workspace: undefined }],
    ['a malformed workspace', { workspace: { version: 1 } }],
    ['a false archived flag', { archived: false }],
    ['a string archived flag', { archived: 'yes' }],
    ['a false lock', { locked: false }],
    ['a malformed first layout', { start: { version: 1 } }],
    ['a zero archive count', { archives: 0 }],
    ['a fractional archive count', { archives: 1.5 }],
  ])('refuses %s', (_label, patch) => {
    const raw = { ...makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1), ...patch }
    expect(parseNamedWorkspace(raw)).toEqual({ ok: false, reason: 'malformed' })
  })

  it('reports an unknown record or layout version', () => {
    const record = makeNamedWorkspace('ws-abc123', 'Thesis', parsed(), 1)
    expect(parseNamedWorkspace({ ...record, version: 9 })).toEqual({ ok: false, reason: 'unknown-version' })
    expect(parseNamedWorkspace({ ...record, workspace: { ...record.workspace, version: 9 } })).toEqual({
      ok: false,
      reason: 'unknown-version',
    })
  })
})
