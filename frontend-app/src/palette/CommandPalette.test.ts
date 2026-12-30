import '../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import '../../../frontend/js/shortcut-letter.js'
import engineSource from '../../../frontend/js/command-palette.js?raw'
import type { ActivityView } from '../features/activity/activity'
import { hashFromDefinition, summaryText } from '../features/search/codec'
import CommandPalette from './CommandPalette.vue'
import type { PaletteRowView, PaletteView } from './types'

function row(partial: Partial<PaletteRowView> & Pick<PaletteRowView, 'index' | 'label'>): PaletteRowView {
  return {
    id: 'row-' + partial.index,
    subtitle: '',
    icon: 'folder',
    section: 'goto',
    heading: '',
    ...partial,
  }
}

function view(partial: Partial<PaletteView> = {}): PaletteView {
  return {
    open: false,
    title: 'Search or jump',
    placeholder: 'Search or jump…',
    query: '',
    scope: 'all',
    navigationTarget: 'current',
    createMode: false,
    activeIndex: 0,
    activeDescendant: '',
    rows: [],
    status: '',
    showHints: false,
    revision: 0,
    ...partial,
  }
}

async function settleFocus(): Promise<void> {
  await nextTick()
  await nextTick()
}

describe('command palette dialog', () => {
  const mounted: Array<{ unmount: () => void }> = []
  let current = view()
  let listener: ((next: PaletteView) => void) | null = null
  const keys: KeyboardEvent[] = []
  const queries: string[] = []
  const pointers: Array<{ index: number; altKey?: boolean; ctrlKey?: boolean }> = []
  let closes = 0

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    document.body.innerHTML = ''
    listener = null
    keys.length = 0
    queries.length = 0
    pointers.length = 0
    closes = 0
    current = view()
    delete window.prksWorkspaceSubscribe
    delete window.prksCommandPaletteView
    delete window.prksCommandPaletteSubscribe
    delete window.prksCommandPaletteSetQuery
    delete window.prksCommandPaletteHandleKey
    delete window.prksCommandPaletteActivateFromPointer
    delete window.prksCloseCommandPalette
    delete window.prksIcon
    delete window.prksRefreshIcons
  })

  function publish(next: PaletteView): void {
    current = next
    listener?.(next)
  }

  function install(): void {
    window.prksIcon = (name) => `<i data-lucide="${name}"></i>`
    window.prksRefreshIcons = () => {}
    window.prksCommandPaletteView = () => current
    window.prksCommandPaletteSubscribe = (fn) => {
      listener = fn
      return () => {
        if (listener === fn) listener = null
      }
    }
    window.prksCommandPaletteSetQuery = (raw) => {
      queries.push(raw)
    }
    window.prksCommandPaletteHandleKey = (event) => {
      keys.push(event)
    }
    window.prksCommandPaletteActivateFromPointer = (index, event) => {
      pointers.push({ index, altKey: event?.altKey, ctrlKey: event?.ctrlKey })
    }
    window.prksCloseCommandPalette = () => {
      closes += 1
    }
    mounted.push(mount(CommandPalette, { attachTo: document.body }))
  }

  it('uses the workspace canvas for both the label and action when side panels change', async () => {
    expect(window.innerWidth).toBeGreaterThan(900)
    let publishWidth!: (narrowFallback: boolean) => void
    let stopped = false
    window.prksWorkspaceSubscribe = (notify) => {
      publishWidth = (narrowFallback) => notify({ narrowFallback } as Parameters<typeof notify>[0])
      publishWidth(true)
      return () => { stopped = true }
    }
    install()
    publish(view({ open: true, rows: [row({ index: 0, label: 'Source', canSplit: true })] }))
    await settleFocus()
    const button = document.querySelector<HTMLButtonElement>('.palette-target button')!
    expect(button.textContent?.trim()).toBe('New tab')
    button.click()
    expect(pointers.at(-1)).toMatchObject({ index: 0, ctrlKey: true, altKey: undefined })
    publishWidth(false)
    await nextTick()
    expect(button.textContent?.trim()).toBe('Split')
    button.click()
    expect(pointers.at(-1)).toMatchObject({ index: 0, ctrlKey: undefined, altKey: true })
    publishWidth(true)
    await nextTick()
    expect(button.textContent?.trim()).toBe('New tab')
    publish(view())
    await nextTick()
    expect(stopped).toBe(true)
  })

  it('keeps the dialog hidden until the engine opens it', async () => {
    install()
    await nextTick()
    const dialog = document.getElementById('prks-command-palette')
    expect(dialog?.hidden).toBe(true)
    expect(dialog?.getAttribute('role')).toBe('dialog')
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.getAttribute('aria-labelledby')).toBe('prks-command-palette-title')
    const status = document.getElementById('prks-command-palette-status')
    expect(status?.getAttribute('role')).toBe('status')
    expect(status?.getAttribute('aria-live')).toBe('polite')
    expect(status?.hidden).toBe(false)
    expect(status?.hasAttribute('hidden')).toBe(false)
    expect(status?.textContent).toBe('')
    expect(status?.matches(':empty')).toBe(true)
    expect(document.getElementById('prks-command-palette-listbox')?.getAttribute('role')).toBe('listbox')
    expect(document.querySelector('[role="option"]')).toBeNull()
  })

  it('paints rows as elements and focuses the input when opened', async () => {
    const opener = document.createElement('button')
    opener.id = 'prks-command-palette-launch'
    document.body.appendChild(opener)
    opener.focus()
    install()
    publish(
      view({
        open: true,
        title: 'Open in split view',
        placeholder: 'Open in split view…',
        revision: 1,
        activeIndex: 1,
        activeDescendant: 'prks-palette-opt-1',
        status: 'Searching library…',
        orientation: 'Here · Work A',
        showHints: true,
        rows: [
          row({ index: 0, id: 'navigate-folders', label: 'Folders', heading: 'Go to', icon: 'folder' }),
          row({
            index: 1,
            id: 'open-work-1',
            label: '<img src=x onerror=alert(1)>',
            subtitle: 'Author · 1991',
            heading: 'Quick open',
            section: 'open',
            icon: 'file-text',
          }),
        ],
      }),
    )
    await settleFocus()
    const dialog = document.getElementById('prks-command-palette')
    expect(dialog?.hidden).toBe(false)
    expect(document.getElementById('prks-command-palette-title')?.textContent).toBe('Open in split view')
    const input = document.getElementById('prks-command-palette-input')
    expect(input).toBeInstanceOf(HTMLInputElement)
    expect(document.activeElement).toBe(input)
    expect(input?.getAttribute('role')).toBe('combobox')
    expect(input?.getAttribute('aria-labelledby')).toBe('prks-command-palette-title')
    expect(input?.getAttribute('aria-expanded')).toBe('true')
    expect(input?.getAttribute('aria-activedescendant')).toBe('prks-palette-opt-1')
    expect(input?.getAttribute('placeholder')).toBe('Open in split view…')
    const options = document.querySelectorAll('[role="option"]')
    expect(options).toHaveLength(2)
    expect(options[1]?.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(options[1]?.querySelector('img')).toBeNull()
    expect(options[1]?.classList.contains('is-active')).toBe(true)
    expect(options[1]?.getAttribute('aria-selected')).toBe('true')
    expect(options[0]?.getAttribute('aria-selected')).toBe('false')
    expect(document.querySelector('.prks-command-palette__heading')?.textContent).toBe('Go to')
    expect(document.querySelector('.prks-command-palette__sub')?.textContent).toBe('Author · 1991')
    const status = document.getElementById('prks-command-palette-status')
    expect(status?.textContent).toBe('Searching library…')
    expect(status?.hidden).toBe(false)
    expect(document.getElementById('prks-command-palette-hints')?.hidden).toBe(false)
    expect(document.getElementById('prks-command-palette-hints')?.textContent).toContain('Here · Work A')
    expect(dialog?.querySelector('#prks-command-palette-results')?.innerHTML.startsWith('<')).toBe(true)
    expect(opener.getAttribute('data-palette-bound')).toBeNull()
  })

  it('forwards keys, the query, scrim dismissal, and pointer modifiers', async () => {
    install()
    publish(
      view({
        open: true,
        revision: 2,
        activeDescendant: 'prks-palette-opt-0',
        rows: [row({ index: 0, label: 'Folders', heading: 'Go to' })],
      }),
    )
    await settleFocus()
    const input = document.getElementById('prks-command-palette-input')
    expect(input).toBeInstanceOf(HTMLInputElement)
    const field = input as HTMLInputElement
    field.value = 'fol'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    expect(queries).toEqual(['fol'])
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ctrlKey: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(keys.map((event) => event.key)).toEqual(['ArrowDown', 'Enter', 'Escape'])
    expect(keys[1]?.ctrlKey).toBe(true)
    document.querySelector('.prks-command-palette__scrim')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(closes).toBe(1)
    const option = document.querySelector('[role="option"]')
    option?.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }))
    option?.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
    expect(pointers).toEqual([
      { index: 0, altKey: true, ctrlKey: false },
      { index: 0, altKey: false, ctrlKey: true },
    ])
  })

  it('hides create hints and leaves the status exposed when the list is empty', async () => {
    install()
    publish(
      view({
        open: true,
        scope: 'create',
        createMode: true,
        title: 'Create…',
        placeholder: 'Create…',
        revision: 3,
        status: 'No create command matches.',
        showHints: false,
          }),
    )
    await nextTick()
    const dialog = document.getElementById('prks-command-palette')
    expect(dialog?.classList.contains('prks-command-palette--create')).toBe(true)
    expect(document.getElementById('prks-command-palette-hints')?.hidden).toBe(true)
    const status = document.getElementById('prks-command-palette-status')
    expect(status?.textContent).toBe('No create command matches.')
    expect(status?.hidden).toBe(false)
    expect(document.querySelector('[role="option"]')).toBeNull()
  })

  it('shows a view that was already open before the dialog mounted', async () => {
    current = view({
      open: true,
      title: 'Search or jump',
      revision: 4,
      activeDescendant: 'prks-palette-opt-0',
      rows: [row({ index: 0, label: 'Recent', heading: 'Go to', icon: 'clock' })],
    })
    window.prksIcon = (name) => `<i data-lucide="${name}"></i>`
    window.prksCommandPaletteView = () => current
    window.prksCommandPaletteSubscribe = (fn) => {
      listener = fn
      return () => {
        if (listener === fn) listener = null
      }
    }
    mounted.push(mount(CommandPalette, { attachTo: document.body }))
    await settleFocus()
    expect(document.getElementById('prks-command-palette')?.hidden).toBe(false)
    expect(document.querySelector('.prks-command-palette__option-label')?.textContent).toBe('Recent')
    expect(document.activeElement).toBe(document.getElementById('prks-command-palette-input'))
  })
})

describe('command palette dialog with the real engine', () => {
  const mounted: Array<{ unmount: () => void }> = []
  const engine = window as Window & {
    prksInitCommandPalette?: () => void
    prksCommandPaletteResetForTests?: () => void
    prksCommandPaletteIsOpen?: () => boolean
    prksWorkspaceCanReopenTab?: () => boolean
  }

  beforeAll(() => {
    engine.prksWorkspaceCanReopenTab = () => false
    const run = new Function(engineSource) as () => void
    run()
    engine.prksInitCommandPalette?.()
  })

  afterEach(() => {
    engine.prksCommandPaletteResetForTests?.()
    vi.unstubAllGlobals()
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    document.body.innerHTML = ''
  })

  async function openFrom(launcher: HTMLButtonElement): Promise<void> {
    launcher.focus()
    mounted.push(mount(CommandPalette, { attachTo: document.body }))
    expect(window.prksOpenCommandPalette?.()).toBe(true)
    await settleFocus()
    expect(document.activeElement?.id).toBe('prks-command-palette-input')
    expect(document.getElementById('prks-command-palette')?.hidden).toBe(false)
  }

  function launcher(): HTMLButtonElement {
    const button = document.createElement('button')
    button.id = 'opener'
    button.setAttribute('data-palette-bound', '1')
    document.body.appendChild(button)
    return button
  }

  it('keeps the full query in the search option names and clears back to the first result', async () => {
    vi.stubGlobal('prksSearchQueryCodec', { hashFromDefinition })
    const opener = launcher()
    await openFrom(opener)
    const input = document.querySelector<HTMLInputElement>('#prks-command-palette-input')!
    input.value = 'research & notes'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settleFocus()
    const scopes = Array.from(document.querySelectorAll<HTMLElement>('[role="option"][aria-label]'))
    expect(scopes.map((item) => item.textContent?.trim())).toEqual(['All fields', 'Keywords', 'People', 'Publishers'])
    for (const item of scopes) {
      expect(item.getAttribute('aria-label')).toContain(input.value)
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await settleFocus()
    expect(window.prksCommandPaletteView?.().activeIndex).toBeGreaterThan(0)
    const clear = document.querySelector<HTMLButtonElement>('[data-palette-clear]')!
    clear.focus()
    clear.click()
    await settleFocus()
    expect(document.querySelector('[data-palette-clear]')).toBeNull()
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(input.getAttribute('aria-activedescendant')).toBe('prks-palette-opt-0')
    expect(engine.prksCommandPaletteIsOpen?.()).toBe(true)
    document.querySelector<HTMLButtonElement>('[data-palette-close]')!.click()
    await nextTick()
    expect(engine.prksCommandPaletteIsOpen?.()).toBe(false)
    expect(document.activeElement).toBe(opener)
  })

  it('returns focus to the query when a late Saved View replaces a splittable Concept', async () => {
    const name = 'Deferred catalog match'
    let resolveSaved!: (views: { id: string, name: string }[]) => void
    const saved = new Promise<{ id: string, name: string }[]>((resolve) => { resolveSaved = resolve })
    vi.stubGlobal('prksSavedViewRecords', { list: () => saved })
    vi.stubGlobal('fetchConcepts', async () => [{ id: 'concept', name }])
    vi.stubGlobal('prksRouteSupportsTile', (hash: string) => hash.startsWith('#/concepts/'))
    await openFrom(launcher())
    const input = document.querySelector<HTMLInputElement>('#prks-command-palette-input')!
    input.value = name
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(window.prksCommandPaletteView?.().rows[0]?.id).toBe('open-concept-concept')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    expect(document.activeElement).toBe(document.querySelector('.palette-target button'))
    resolveSaved([{ id: 'saved', name }])
    await flushPromises()
    expect(window.prksCommandPaletteView?.().rows[0]?.id).toBe('open-saved-view-saved')
    expect(document.querySelector('.palette-target button')).toBeNull()
    expect(document.activeElement).toBe(input)
  })

  it('recovers Tab from outside the palette and yields to confirmation dialogs', async () => {
    const opener = launcher()
    await openFrom(opener)
    const input = document.querySelector<HTMLInputElement>('#prks-command-palette-input')!
    const close = document.querySelector<HTMLButtonElement>('[data-palette-close]')!
    const tab = (shiftKey: boolean) => new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
    opener.focus()
    expect(opener.dispatchEvent(tab(false))).toBe(false)
    expect(document.activeElement).toBe(input)
    input.blur()
    expect(document.body.dispatchEvent(tab(true))).toBe(false)
    expect(document.activeElement).toBe(close)
    for (const flag of ['prksIsModalConfirmOpen', 'prksIsModalUnsavedConfirmOpen']) {
      vi.stubGlobal(flag, () => true)
      opener.focus()
      expect(opener.dispatchEvent(tab(false))).toBe(true)
      expect(document.activeElement).toBe(opener)
      vi.stubGlobal(flag, () => false)
    }
    close.click()
    await nextTick()
    expect(opener.dispatchEvent(tab(false))).toBe(true)
  })

  const HOUR = 3_600_000
  const recent = (type: 'work' | 'project', id: string, title: string, page: number | null, hours = 0) =>
    ({ type, id, title, page, at: Date.now() - hours * HOUR })
  const searched = (q: string, results: number) =>
    ({ search: { mode: 'all' as const, q, tag: '', author: '', publisher: '', copy_kind: '' as const, copy_place: '' }, results, at: Date.now() })

  function stubActivity(view: ActivityView): { clears: number, notify: () => void } {
    const seen = { clears: 0, notify: () => {} }
    vi.stubGlobal('prksActivity', {
      view: () => view, refresh: async () => {}, clearSearches: () => { seen.clears += 1; view = { ...view, searches: [] }; seen.notify() },
      subscribe: (listener: () => void) => { seen.notify = listener; return () => {} },
    })
    return seen
  }
  const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  const press = (key: string) => document.getElementById('prks-command-palette-input')!
    .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

  it('starts with the last files, projects and searches, and Enter opens the first', async () => {
    vi.stubGlobal('prksSearchQueryCodec', { hashFromDefinition, summaryText })
    vi.stubGlobal('prksGetFocusedTabContext', () => ({ tabId: 't', getEntity: () => null, lastResolvedRoute: { name: 'work', canonicalHash: '#/works/open?view=read' } }))
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    stubActivity({
      records: [recent('work', 'open', 'The open one', 3), recent('work', 'a', 'Tides', 12), recent('project', 'p', 'Shores', null, 24),
        recent('work', 'b', 'Moons', null), recent('work', 'c', 'Four', null), recent('work', 'd', 'Five', null)],
      searches: [searched('gap', 4), searched('one', 1), searched('two', 2), searched('three', 3)],
      keepSearches: true,
    })
    await openFrom(launcher())
    const groups = [...document.querySelectorAll('[role="group"]')]
    const named = (group: Element) => document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent
    expect(groups.slice(0, 3).map(named)).toEqual(['Continue', 'Last searches', 'Create'])
    const listbox = document.querySelector('[role="listbox"]')!
    expect(listbox.getAttribute('aria-owns')).toBe(groups.map((group) => group.id).join(' '))
    expect(options().slice(0, 7).map((option) => option.textContent)).toEqual([
      'Tidespage 12 · today', 'ShoresProject · yesterday', 'Moonstoday', 'Fourtoday', 'gap4 results', 'one1 result', 'two2 results'])
    press('Enter')
    expect(navigate).toHaveBeenCalledWith('#/works/a', { target: 'current', tabId: 't' })
  })

  it('clears the last searches with a button beside their heading and gives the focus back', async () => {
    vi.stubGlobal('prksSearchQueryCodec', { hashFromDefinition, summaryText })
    const seen = stubActivity({ records: [], searches: [searched('gap', 4)], keepSearches: true })
    await openFrom(launcher())
    const clear = document.querySelector<HTMLButtonElement>('.palette-clear')!
    expect(clear.closest('[role="group"], [role="listbox"]')).toBeNull()
    clear.focus()
    clear.click()
    await settleFocus()
    expect(seen.clears).toBe(1)
    expect(document.querySelector('.palette-clear')).toBeNull()
    expect(document.activeElement?.id).toBe('prks-command-palette-input')
  })

  it('names only the keys that do something with the highlighted row', async () => {
    let narrow = false
    let notify: (projection: { narrowFallback: boolean }) => void = () => {}
    vi.stubGlobal('prksWorkspaceSubscribe', (listener: typeof notify) => { notify = listener; listener({ narrowFallback: narrow }); return () => {} })
    vi.stubGlobal('prksRouteSupportsTile', (hash: string) => hash.startsWith('#/works/'))
    stubActivity({ records: [recent('work', 'a', 'Tides', 12), recent('project', 'p', 'Shores', null)], searches: [], keepSearches: true })
    await openFrom(launcher())
    const hints = () => [...document.querySelectorAll('.palette-hint')].map((hint) => hint.textContent)
    expect(hints()).toEqual(['↵EnterOpen', 'Ctrl↵EnterNew tab', 'Alt↵EnterSplit', '↑Arrow keys↓Move'])
    narrow = true
    notify({ narrowFallback: true })
    await nextTick()
    expect(hints()).not.toContain('Alt↵EnterSplit')
    press('ArrowDown')
    await nextTick()
    expect(hints()).toEqual(['↵EnterOpen', 'Ctrl↵EnterNew tab', '↑Arrow keys↓Move'])
    press('ArrowDown')
    await nextTick()
    expect(hints()).toEqual(['↵EnterOpen', '↑Arrow keys↓Move'])
  })

  it('lists an action that cannot run now with the reason, and Enter leaves it alone', async () => {
    const run = vi.fn()
    vi.stubGlobal('prksRunPaletteAction', run)
    vi.stubGlobal('prksPaletteActions', () => [
      { id: 'download-backup', label: 'Download backup', keywords: [], icon: 'download', unavailable: 'Needs a connection to PRKS' },
      { id: 'theme-dark', label: 'Theme: Dark', keywords: ['night'], icon: 'moon' },
    ])
    await openFrom(launcher())
    const type = async (query: string) => { window.prksCommandPaletteSetQuery!(query); await nextTick() }
    await type('download')
    expect(options()[0]?.textContent).toBe('Download backupNeeds a connection to PRKS')
    expect(options()[0]?.getAttribute('aria-disabled')).toBe('true')
    press('Enter')
    expect(run).not.toHaveBeenCalled()
    expect(engine.prksCommandPaletteIsOpen?.()).toBe(true)
    await type('night')
    press('Enter')
    expect(run).toHaveBeenCalledWith('theme-dark')
  })

  it('puts the file opened last first when two titles fit equally well, and says how many results there are', async () => {
    vi.stubGlobal('__prksPaletteDebounceMs', 0)
    vi.stubGlobal('prksConsumeApiError', () => null)
    vi.stubGlobal('fetchSearch', async () => ['x', 'y', 'z'].map((id) => ({ id, title: id === 'z' ? 'Low tides' : `Tides ${id}` })))
    stubActivity({ records: [recent('work', 'z', 'Low tides', null), recent('work', 'y', 'Tides y', null)], searches: [], keepSearches: true })
    await openFrom(launcher())
    window.prksCommandPaletteSetQuery!('tides')
    await flushPromises()
    expect(options().map((option) => option.id && option.querySelector('.prks-command-palette__option-label')?.textContent))
      .toEqual(['Tides y', 'Tides x', 'Low tides'])
    expect(document.querySelector('.prks-command-palette__panel > .prks-sr-only[role="status"]')?.textContent).toBe('3 results')
  })

  it('keeps keyboard focus in the palette at either end of the toolbar', async () => {
    await openFrom(launcher())
    const input = document.querySelector<HTMLInputElement>('#prks-command-palette-input')!
    const close = document.querySelector<HTMLButtonElement>('[data-palette-close]')!
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    expect(document.activeElement).toBe(close)
    close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(document.activeElement).toBe(input)
  })

  it('leaves navigation, acceptance and cancellation to the composing input method', async () => {
    await openFrom(launcher())
    const input = document.getElementById('prks-command-palette-input')!
    for (const key of ['ArrowDown', 'Enter', 'Escape']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    await settleFocus()
    expect(window.prksCommandPaletteView?.().activeIndex).toBe(0)
    expect(engine.prksCommandPaletteIsOpen?.()).toBe(true)
    expect(document.activeElement).toBe(input)

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await settleFocus()
    expect(window.prksCommandPaletteView?.().activeIndex).toBe(1)
  })

  it('Escape on the input closes through the engine and restores the opener', async () => {
    const opener = launcher()
    await openFrom(opener)
    document.getElementById('prks-command-palette-input')?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    await nextTick()
    expect(engine.prksCommandPaletteIsOpen?.()).toBe(false)
    expect(document.getElementById('prks-command-palette')?.hidden).toBe(true)
    expect(document.activeElement).toBe(opener)
  })

  it('the scrim dismisses through the engine and restores the opener', async () => {
    const opener = launcher()
    await openFrom(opener)
    document.querySelector('.prks-command-palette__scrim')?.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )
    await nextTick()
    expect(engine.prksCommandPaletteIsOpen?.()).toBe(false)
    expect(document.getElementById('prks-command-palette')?.hidden).toBe(true)
    expect(document.activeElement).toBe(opener)
  })
})
