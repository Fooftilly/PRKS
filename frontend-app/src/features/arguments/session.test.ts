import '../../../../frontend/js/research-links.js'
import { flushPromises } from '@vue/test-utils'
import { argumentCreateFailure, createArgumentEntry } from './create'
import { assessDetailEditLeave } from '../detail-edit-leave'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import {
  ARGUMENTS_RETAIN_SURFACE_KEY,
  presentArgumentDetail,
  presentArgumentsIndex,
  registerArgumentsBridge,
  resetArgumentsSessionForTests,
} from './session'

afterEach(() => {
  sessionStorage.clear()
  resetArgumentsSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksPageHeaderIconHtml
  delete window.prksIcon
  delete window.prksRefreshIcons
  delete window.prksResearchMarkdownHtml
  delete window.prksEscapeHtml
  delete window.prksPrepareArgumentEdit
  delete window.prksCommitArgumentEditorDraft
  delete window.prksPromptTextDialog
  delete window.prksConfirmDestructive
  delete window.prksTabContextOwnsEntityRoute
  delete window.prksNavigate
  delete window.prksAlertDialog
  delete window.prksOpenResearchPicker
  delete window.fetchArguments
  delete window.fetchPositions
  delete window.fetchWorks
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(tabId = 'tab') {
  return {
    tabId,
    isCurrent: () => true,
    ui: { argumentEditing: false },
    lastResolvedRoute: { name: 'argument-detail' as const },
    getEntity: () => ({ id: 'A1' }),
  }
}

function paintHelpers(): void {
  window.prksPageHeaderIconHtml = () => ''
  window.prksIcon = () => '<svg data-icon="messages-square"></svg>'
  window.prksRefreshIcons = () => {}
  window.prksEscapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  window.prksResearchMarkdownHtml = (text) => `<p>${text || ''}</p>`
}

function coordinationOwner() {
  const cleanups = new Set<() => void>()
  const pane: {
    tabId: string
    isCurrent: () => boolean
    registerCleanup: (fn: () => void) => () => void
    [ARGUMENTS_RETAIN_SURFACE_KEY]?: boolean
  } = {
    tabId: 'coord',
    isCurrent: () => true,
    registerCleanup(fn: () => void) {
      cleanups.add(fn)
      return () => {
        cleanups.delete(fn)
      }
    },
  }
  return { cleanups, pane }
}

function presentBaseDetail(el: HTMLElement, pane: ReturnType<typeof owner>, generation = 1, internalRefresh = false): void {
  presentArgumentDetail({
    internalRefresh,
    owner: pane,
    host: el,
    argument: {
      id: 'A1',
      name: 'Base',
      kind: 'argument',
      main_text: 'Body',
      targets: [],
      sources: [],
      responses: [],
      mentions: [],
      verdicts: [{ id: 'supports', label: 'Supports' }],
    },
    argumentId: 'A1',
    generation,
  })
}

const rows = [
  {
    id: 'A1',
    name: 'Alienation',
    kind: 'stance',
    main_text: 'Labor becomes a commodity',
    response_count: 1,
    targets: [],
    sources: [],
  },
  {
    id: 'A2',
    name: 'Unrelated Argument',
    kind: 'argument',
    main_text: 'A separate claim',
    response_count: 0,
    targets: [],
    sources: [],
  },
]

describe('Arguments route bridge', () => {
  it('renders independent Main and Secondary index owners', () => {
    paintHelpers()
    const mainHost = host()
    const secondaryHost = host()
    presentArgumentsIndex({
      owner: owner('main'),
      host: mainHost,
      items: [rows[0]],
      generation: 4,
      shell: true,
    })
    presentArgumentsIndex({
      owner: owner('side'),
      host: secondaryHost,
      kind: 'argument',
      items: [rows[1]],
      generation: 1,
      shell: false,
    })
    expect(mainHost.textContent).toContain('Alienation')
    expect(mainHost.textContent).not.toContain('Unrelated Argument')
    expect(secondaryHost.textContent).toContain('Unrelated Argument')
    const main = { tabId: 'main', isCurrent: () => true }
    const side = { tabId: 'side', isCurrent: () => true }
    presentArgumentsIndex({ owner: main, host: mainHost, items: [rows[0]], generation: 5, shell: true })
    presentArgumentsIndex({
      owner: side,
      host: secondaryHost,
      kind: 'argument',
      items: [rows[1]],
      generation: 2,
      shell: false,
    })
    expect(readRouteSurface(main)?.canonicalHash).toBe('#/arguments')
    expect(readRouteSurface(main)?.ownsMainShell).toBe(true)
    expect(readRouteSurface(side)?.ownsMainShell).toBe(false)
    expect(readRouteSurface(side)?.canonicalHash).toBe('#/arguments?kind=argument')
    expect(mainHost.querySelector('[data-prks-argument-rows]')?.id).toBe('prks-arg-main-rows')
    expect(secondaryHost.querySelector('[data-prks-argument-rows]')?.id).toBe('prks-arg-side-rows')
    expect(mainHost.querySelector('[data-prks-argument-rows]')?.getAttribute('aria-labelledby')).toBe(
      'prks-arg-main-kind-all',
    )
    expect(secondaryHost.querySelector('[data-prks-argument-rows]')?.getAttribute('aria-labelledby')).toBe(
      'prks-arg-side-kind-argument',
    )
    expect(mainHost.querySelector('[data-arg-filter="all"]')?.getAttribute('aria-controls')).toBe(
      'prks-arg-main-rows',
    )
    expect(secondaryHost.querySelector('[data-arg-filter="argument"]')?.getAttribute('aria-controls')).toBe(
      'prks-arg-side-rows',
    )
    expect(mainHost.querySelector('#prks-arg-side-kind-argument')).toBeNull()
    expect(secondaryHost.querySelector('#prks-arg-main-kind-all')).toBeNull()
  })

  it('filters kind in the projection and searches name and main text locally', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    paintHelpers()
    const pane = owner()
    const el = host()
    presentArgumentsIndex({ owner: pane, host: el, kind: 'stance', items: rows, generation: 1 })
    expect(el.querySelector('[data-arg-filter="stance"]')?.classList.contains('is-active')).toBe(true)
    expect(el.textContent).toContain('Alienation')
    expect(el.textContent).toContain('Unrelated Argument')
    const search = el.querySelector<HTMLInputElement>('#prks-argument-search')
    expect(search).not.toBeNull()
    search!.value = 'commodity'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(el.textContent).toContain('Alienation')
    expect(el.textContent).not.toContain('Unrelated Argument')
    search!.value = 'separate claim'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(el.textContent).toContain('Unrelated Argument')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('paints cached empty and unavailable index states without fetch', () => {
    paintHelpers()
    const pane = owner()
    const el = host()
    presentArgumentsIndex({ owner: pane, host: el, kind: 'argument', items: [], generation: 1 })
    expect(el.textContent).toContain('No Arguments yet.')
    expect(el.querySelector('#prks-argument-new-empty')).not.toBeNull()
    expect(el.querySelector('#prks-stance-new-empty')).toBeNull()
    presentArgumentsIndex({
      owner: pane,
      host: el,
      availability: 'unavailable',
      items: rows,
      generation: 2,
    })
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(el.textContent).toContain('We will load Arguments & Stances as soon as the connection is back.')
    expect(el.textContent).not.toContain('Alienation')
    expect(el.querySelector('#prks-argument-new')).toBeNull()

    presentArgumentsIndex({ owner: pane, host: el, kind: 'all', items: [], generation: 4 })
    expect(el.textContent).toContain('No Arguments or Stances yet.')
    expect(el.querySelector('#prks-argument-new')).not.toBeNull()
    expect(el.querySelector('#prks-stance-new')).not.toBeNull()
    expect(el.querySelector('#prks-argument-new-empty')).not.toBeNull()
    expect(el.querySelector('#prks-stance-new-empty')).toBeNull()
  })

  it('renders Stance-only empty state and a populated Argument filter with native routes', () => {
    paintHelpers()
    const pane = owner('filtered')
    const el = host()
    presentArgumentsIndex({ owner: pane, host: el, kind: 'stance', items: [], generation: 1 })
    expect(el.querySelector('[data-prks-argument-rows] .prks-research-index__empty .meta-row')?.textContent?.trim()).toBe(
      'No Stances yet.',
    )
    expect(el.querySelector('#prks-stance-new-empty')).not.toBeNull()
    expect(el.querySelector('#prks-argument-new-empty')).toBeNull()
    expect(el.textContent).not.toContain('No Arguments or Stances yet.')
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/arguments?kind=stance')

    presentArgumentsIndex({ owner: pane, host: el, kind: 'argument', items: [rows[1]], generation: 2 })
    const visible = el.querySelectorAll('[data-prks-argument-rows] .prks-research-row')
    expect(visible).toHaveLength(1)
    expect(visible[0]?.textContent).toContain('Unrelated Argument')
    expect(el.querySelector('#prks-stance-new-empty')).toBeNull()
    expect(el.querySelector('#prks-argument-new-empty')).toBeNull()
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/arguments?kind=argument')
  })

  it('paints detail overlays, unavailable, and not-found without fetch', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    paintHelpers()
    const pane = owner()
    const el = host()
    presentArgumentDetail({
      owner: pane,
      host: el,
      argument: {
        id: 'A1',
        name: 'Pending rename',
        kind: 'argument',
        main_text: 'after the edit',
        targets: [
          { type: 'position', id: 'P1', name: 'Pending position', verdict_id: 'supports', verdict_label: 'Supports' },
          { type: 'argument', id: 'A2', name: 'Pending argument', kind: 'argument', verdict_id: 'opposes' },
        ],
        sources: [{ work_id: 'W1', work_title: 'Renamed work', pages: '4', authors: [] }],
        responses: ['A3', 'A4', 'A5'].map((id) => (
          { id, name: 'Pending response', kind: 'argument', verdict_label: 'Opposes' })),
        mentions: ['W2', 'W3', 'W4', 'W5'].map((id) => ({ work_id: id, title: 'Mention title' })),
      },
      argumentId: 'A1',
      generation: 1,
    })
    expect(el.querySelector('#prks-arg-view-graph')).not.toBeNull()
    expect(el.querySelector('#prks-arg-edit')?.getAttribute('data-prks-role')).toBe(
      'argument-mutation-control',
    )
    expect(el.querySelector('#prks-arg-delete')?.className).toContain('prks-btn--quiet-danger')
    expect(el.textContent).toContain('Pending position')
    expect(el.textContent).toContain('Pending argument')
    expect(el.textContent).toContain('Pending response')
    expect(el.textContent).toContain('Renamed work')
    expect(el.textContent).toContain('Mention title')
    expect(el.querySelector('.research-entity__section-count')?.textContent).toBe('2')
    // These counts use the actual ArgumentDetailRoute + shared section header.
    // Keep the independent section counts, not merely the first one.
    for (const [heading, count] of [
      ['prks-arg-targets-h', '2'],
      ['prks-arg-sources-h', '1'],
      ['prks-arg-resp-h', '3'],
      ['prks-arg-mentions-h', '4'],
    ]) {
      expect(el.querySelector(`#${heading}`)?.parentElement?.querySelector('.research-entity__section-count')?.textContent).toBe(count)
    }
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/arguments/A1')
    expect(fetchMock).not.toHaveBeenCalled()

    presentArgumentDetail({
      owner: pane,
      host: el,
      availability: 'not-found',
      argumentId: 'missing',
      generation: 2,
    })
    expect(el.textContent).toContain('Argument not found')

    presentArgumentDetail({
      owner: pane,
      host: el,
      availability: 'unavailable',
      argument: { id: 'A1', name: 'Pending rename' },
      argumentId: 'A1',
      generation: 3,
    })
    expect(el.textContent).toContain('Argument or Stance not available offline')
    expect(el.textContent).toContain('This page was not opened on this device before')
    expect(el.textContent).not.toContain('Pending rename')
  })

  it('jumps only to populated sections of its own pane without navigating', () => {
    paintHelpers()
    const argument = {
      id: 'A1', name: 'Test', kind: 'stance',
      sources: [{ work_id: 'W1', work_title: 'Work', pages: '4', authors: [] }],
      mentions: [{ work_id: 'W2', title: 'Note' }],
    }
    const el = host()
    const pane = owner('side')
    presentArgumentDetail({ owner: owner('main'), host: host(), argument, argumentId: 'A1', generation: 1 })
    presentArgumentDetail({ owner: pane, host: el, argument, argumentId: 'A1', generation: 1 })
    const jumps = el.querySelectorAll<HTMLButtonElement>('.argument-jumps button')
    expect(Array.from(jumps, button => button.getAttribute('aria-label'))).toEqual(['Sources 1', 'Mentioned in notes 1'])
    jumps[0]!.click()
    expect(document.activeElement).toBe(el.querySelector('#prks-arg-sources-h'))
    expect((document.activeElement as HTMLElement).dataset.prksSectionTarget).toBe('')
    jumps[1]!.click()
    expect(document.activeElement).toBe(el.querySelector('#prks-arg-mentions-h'))
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/arguments/A1')
  })

  it('renders empty Argument relationships with zero counts and context-aware wording', () => {
    paintHelpers()
    const pane = owner('empty-relations')
    const el = host()
    presentBaseDetail(el, pane)
    expect(el.querySelector('.argument-jumps')).toBeNull()
    const sections = [
      ['prks-arg-targets-h', 'No targets.'],
      ['prks-arg-sources-h', 'No sources.'],
      ['prks-arg-resp-h', 'No responses.'],
      ['prks-arg-mentions-h', 'Not mentioned in research notes.'],
    ]
    for (const [heading, emptyText] of sections) {
      const title = el.querySelector(`#${heading}`)
      expect(title).not.toBeNull()
      expect(title?.parentElement?.querySelector('.research-entity__section-count')?.textContent).toBe('0')
      expect(title?.closest('.research-entity__section')?.querySelector(':scope > p.meta-row')?.textContent?.trim()).toBe(emptyText)
    }
  })

  it('pins the form it shows when Edit opens, and saves against that session', async () => {
    paintHelpers()
    const session = { argument_id: 'A1' }
    const prepare = vi.fn(async () => session)
    const commit = vi.fn(async () => ({ id: 'A1' }))
    window.prksPrepareArgumentEdit = prepare
    window.prksCommitArgumentEditorDraft = commit
    window.prksTabContextOwnsEntityRoute = () => true
    const pane = owner()
    const el = host()
    presentBaseDetail(el, pane)
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(prepare).toHaveBeenCalledWith('A1', expect.objectContaining({ name: 'Base', main_text: 'Body' }))
    const text = el.querySelector<HTMLTextAreaElement>('#prks-arg-text')
    if (!text) throw new Error('no main text field')
    el.querySelector<HTMLInputElement>('input[value="stance"]')!.click()
    text.value = 'Edited body'
    text.dispatchEvent(new Event('input'))
    el.querySelector<HTMLButtonElement>('#prks-arg-form button[type=submit]')?.click()
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(commit).toHaveBeenCalledWith('A1',
      expect.objectContaining({ name: 'Base', kind: 'stance', main_text: 'Edited body' }), session)
  })

  it('enters edit, cancels without saving, and leaves edit after a retained generation change', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = vi.fn(async (argumentId: string) => ({ argument_id: argumentId }))
    window.prksCommitArgumentEditorDraft = vi.fn(async () => ({ id: 'A1' }))
    window.prksTabContextOwnsEntityRoute = () => true
    const pane = owner()
    const el = host()
    presentBaseDetail(el, pane)
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
    await nextTick()
    await Promise.resolve()
    await nextTick()
    expect(el.querySelector('#prks-arg-form')).not.toBeNull()
    expect(pane.ui.argumentEditing).toBe(true)
    el.querySelector<HTMLButtonElement>('#prks-arg-cancel')?.click()
    await nextTick()
    expect(el.querySelector('#prks-arg-form')).toBeNull()
    expect(pane.ui.argumentEditing).toBe(false)
    expect(window.prksCommitArgumentEditorDraft).not.toHaveBeenCalled()

    el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
    await nextTick()
    await Promise.resolve()
    await nextTick()
    expect(el.querySelector('#prks-arg-form')).not.toBeNull()
    presentBaseDetail(el, pane, 2)
    await nextTick()
    expect(el.querySelector('#prks-arg-form')).toBeNull()
    expect(el.querySelector('#prks-arg-edit')).not.toBeNull()
  })

  it('keeps index search across a retained same-route refresh and clears on leave', async () => {
    paintHelpers()
    const { cleanups, pane } = coordinationOwner()
    const routeHost = host()
    presentArgumentsIndex({ owner: pane, host: routeHost, items: rows, generation: 1 })
    const search = routeHost.querySelector<HTMLInputElement>('#prks-argument-search')
    search!.value = 'alien'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(routeHost.textContent).toContain('Alienation')
    expect(routeHost.textContent).not.toContain('Unrelated Argument')

    pane[ARGUMENTS_RETAIN_SURFACE_KEY] = true
    const drained = Array.from(cleanups)
    cleanups.clear()
    drained.forEach((fn) => fn())
    pane[ARGUMENTS_RETAIN_SURFACE_KEY] = false
    expect(routeHost.querySelector('[data-prks-arguments-index-view]')).not.toBeNull()

    presentArgumentsIndex({ owner: pane, host: routeHost, items: rows, generation: 2 })
    await nextTick()
    expect(routeHost.querySelector<HTMLInputElement>('#prks-argument-search')?.value).toBe('alien')
    expect(routeHost.textContent).not.toContain('Unrelated Argument')

    const leave = Array.from(cleanups)
    cleanups.clear()
    leave.forEach((fn) => fn())
    expect(routeHost.querySelector('[data-prks-arguments-index-view]')).toBeNull()
  })

  it('unmounts a failed retained refresh before the retry view and on later leave', async () => {
    paintHelpers()
    const { cleanups, pane } = coordinationOwner()
    const contentDiv = document.createElement('div')
    document.body.appendChild(contentDiv)
    const routeHost = document.createElement('div')
    routeHost.setAttribute('data-prks-vue-route-host', 'true')
    contentDiv.appendChild(routeHost)
    presentArgumentsIndex({ owner: pane, host: routeHost, items: rows, generation: 1 })
    pane[ARGUMENTS_RETAIN_SURFACE_KEY] = true
    const drained = Array.from(cleanups)
    cleanups.clear()
    drained.forEach((fn) => fn())
    pane[ARGUMENTS_RETAIN_SURFACE_KEY] = false
    expect(cleanups.size).toBe(1)

    dismissRouteSurface(pane)
    expect(routeHost.querySelector('[data-prks-arguments-index-view]')).toBeNull()
    contentDiv.innerHTML = '<p><button type="button" id="prks-route-retry">Retry</button></p>'
    expect(contentDiv.querySelector('[data-prks-arguments-index-view]')).toBeNull()
    const leave = Array.from(cleanups)
    cleanups.clear()
    leave.forEach((fn) => fn())
    expect(document.body.querySelector('[data-prks-arguments-index-view]')).toBeNull()
  })

  it('marks awaited creates busy and restores them after the prompt', async () => {
    paintHelpers()
    let release: (value: string | null) => void = () => {}
    window.prksPromptTextDialog = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const pane = {
      ...owner(),
      lastResolvedRoute: { name: 'arguments' as const },
    }
    const el = host()
    presentArgumentsIndex({ owner: pane, host: el, items: rows, generation: 1 })
    el.querySelector<HTMLButtonElement>('#prks-argument-new')?.click()
    await nextTick()
    const argumentBtn = el.querySelector<HTMLButtonElement>('#prks-argument-new')
    const stanceBtn = el.querySelector<HTMLButtonElement>('#prks-stance-new')
    expect(argumentBtn?.getAttribute('aria-busy')).toBe('true')
    expect(argumentBtn?.disabled).toBe(true)
    expect(argumentBtn?.textContent).toContain('Creating…')
    expect(stanceBtn?.disabled).toBe(true)
    expect(stanceBtn?.textContent?.trim()).toBe('Stance')
    expect(stanceBtn?.getAttribute('aria-label')).toBe('New Stance')
    release(null)
    await nextTick()
    await Promise.resolve()
    await nextTick()
    expect(argumentBtn?.getAttribute('aria-busy')).toBeNull()
    expect(argumentBtn?.disabled).toBe(false)
    expect(argumentBtn?.textContent?.trim()).toBe('Argument')
    expect(argumentBtn?.getAttribute('aria-label')).toBe('New Argument')
    expect(stanceBtn?.disabled).toBe(false)
  })

  it('opens a new Argument in its form with the caret in Main text, once', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = vi.fn(async () => ({ argument_id: 'A1' }))
    window.prksTabContextOwnsEntityRoute = () => true
    const navigate = vi.fn()
    onTestFinished(() => { delete window.createArgument })
    const create = async (id: string) => {
      window.createArgument = async () => ({ id })
      await createArgumentEntry({
        kind: 'argument', title: 'New Argument', failure: argumentCreateFailure('argument'), tabId: 't', current: () => true, open: navigate,
      })
    }
    window.prksPromptTextDialog = vi.fn(async () => 'Base')
    await create('A1')
    expect(navigate).toHaveBeenCalledWith('#/arguments/A1')
    const el = host()
    presentBaseDetail(el, owner('new'))
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prks-arg-text'))
    el.querySelector<HTMLButtonElement>('#prks-arg-cancel')!.click()
    await nextTick()
    expect(el.querySelector('#prks-arg-text')).toBeNull()
    presentBaseDetail(host(), owner('later'))
    await create('A2')
    presentBaseDetail(host(), owner('other'))
    presentBaseDetail(host(), owner('last'))
    await flushPromises()
    expect(document.querySelector('#prks-arg-text')).toBeNull()
  })

  it('protects a changed Argument in its pane, including across a retained refresh', async () => {
    paintHelpers()
    const pane = owner('editing')
    const el = host()
    const session = { argument_id: 'A1' }
    window.prksPrepareArgumentEdit = vi.fn(async () => session)
    window.prksTabContextOwnsEntityRoute = () => true
    const confirm = vi.fn(() => false)
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', confirm)
    presentBaseDetail(el, pane)
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')!.click()
    await nextTick()
    await nextTick()
    await nextTick()
    expect(await assessDetailEditLeave(pane)).toBeNull()
    const name = el.querySelector<HTMLInputElement>('#prks-arg-name')!
    const type = (value: string) => {
      name.value = value
      name.dispatchEvent(new Event('input', { bubbles: true }))
    }
    type('New claim')
    expect(pageLeaveGuard().held()).toContain('detail-edit:editing')
    expect(await assessDetailEditLeave(owner('other'))).toBeNull()
    expect(confirm).not.toHaveBeenCalled()
    expect(await assessDetailEditLeave(pane)).toMatchObject({ status: 'rejected-unsaved-edit' })
    type('Base')
    expect(pageLeaveGuard().held()).not.toContain('detail-edit:editing')
    type('Keep me')
    pageLeaveGuard().releaseTab('editing')
    pane.ui.argumentEditing = false
    presentBaseDetail(el, pane, 2, true)
    await nextTick()
    expect(el.querySelector<HTMLInputElement>('#prks-arg-name')?.value).toBe('Keep me')
    expect(pane.ui.argumentEditing).toBe(true)
    expect(pageLeaveGuard().held()).toContain('detail-edit:editing')
    expect(window.prksPrepareArgumentEdit).toHaveBeenCalledTimes(1)
    confirm.mockReturnValue(true)
    expect(await assessDetailEditLeave(pane)).toBeNull()
    expect(confirm).toHaveBeenCalledTimes(2)
    // Another pane can still veto a batch close. Approval cannot erase this draft.
    expect(name.value).toBe('Keep me')
    const save = vi.fn(async () => ({ id: 'A1' }))
    window.prksCommitArgumentEditorDraft = save
    el.querySelector<HTMLButtonElement>('#prks-arg-form button[type=submit]')!.click()
    await nextTick()
    await nextTick()
    await nextTick()
    expect(save).toHaveBeenCalledWith('A1', expect.objectContaining({ name: 'Keep me' }), session)
    expect(pageLeaveGuard().held()).not.toContain('detail-edit:editing')
  })

  it('marks edit and save busy, then restores save after a failed commit', async () => {
    paintHelpers()
    let releaseEdit: () => void = () => {}
    window.prksPrepareArgumentEdit = (argumentId) =>
      new Promise((resolve) => {
        releaseEdit = () => resolve({ argument_id: argumentId })
      })
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksAlertDialog = vi.fn(async () => {})
    const pane = owner()
    const el = host()
    presentBaseDetail(el, pane)
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
    await nextTick()
    const editBtn = el.querySelector<HTMLButtonElement>('#prks-arg-edit')
    expect(editBtn?.getAttribute('aria-busy')).toBe('true')
    expect(editBtn?.disabled).toBe(true)
    expect(editBtn?.textContent).toContain('Editing…')
    expect(el.querySelector<HTMLButtonElement>('#prks-arg-response')?.disabled).toBe(true)
    releaseEdit()
    await nextTick()
    await Promise.resolve()
    await nextTick()
    expect(el.querySelector('#prks-arg-form')).not.toBeNull()

    // The edit action releases the other controls on its final render.
    await nextTick()
    expect(el.querySelector<HTMLButtonElement>('#prks-arg-form button[type=submit]')?.disabled).toBe(false)
    let rejectSave: (err: Error) => void = () => {}
    window.prksCommitArgumentEditorDraft = () =>
      new Promise((_, reject) => {
        rejectSave = reject
      })
    el.querySelector<HTMLButtonElement>('#prks-arg-form button[type=submit]')?.click()
    await nextTick()
    const saveBtn = el.querySelector<HTMLButtonElement>('#prks-arg-form button[type=submit]')
    expect(saveBtn?.getAttribute('aria-busy')).toBe('true')
    expect(saveBtn?.disabled).toBe(true)
    expect(saveBtn?.textContent).toContain('Saving…')
    const cancel = el.querySelector<HTMLButtonElement>('#prks-arg-cancel')!
    const stance = el.querySelector<HTMLInputElement>('input[value="stance"]')!
    expect(cancel.disabled).toBe(true)
    expect(stance.disabled).toBe(true)
    rejectSave(new Error('revision'))
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(saveBtn?.getAttribute('aria-busy')).toBeNull()
    expect(saveBtn?.disabled).toBe(false)
    expect(saveBtn?.textContent).toContain('Save')
    expect(cancel.disabled).toBe(false)
    expect(stance.disabled).toBe(false)
    expect(el.querySelector('#prks-arg-form')).not.toBeNull()
  })

  it('keeps a pending target picker on its row after an earlier row is removed', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = async (argumentId) => ({ argument_id: argumentId })
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOpenResearchPicker = vi.fn()
    let releaseArgs = () => {}
    window.fetchArguments = () =>
      new Promise((resolve) => {
        releaseArgs = () => resolve([])
      })
    window.fetchPositions = async () => []
    const pane = owner()
    const el = host()
    presentArgumentDetail({
      owner: pane,
      host: el,
      argument: {
        id: 'A1',
        name: 'Base',
        kind: 'argument',
        main_text: 'Body',
        targets: [
          { type: 'position', id: 'P0', name: 'First', kind: '', verdict_id: 'supports', verdict_label: 'Supports' },
          { type: 'argument', id: 'A2', name: 'Second', kind: 'argument', verdict_id: 'opposes', verdict_label: 'Opposes' },
        ],
        sources: [],
        responses: [],
        mentions: [],
        verdicts: [
          { id: 'supports', label: 'Supports' },
          { id: 'opposes', label: 'Opposes' },
        ],
      },
      argumentId: 'A1',
      generation: 1,
    })
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    const picks = () => [...el.querySelectorAll<HTMLButtonElement>('[data-pick="target"]')]
    expect(el.querySelector('#prks-arg-form')).not.toBeNull()
    expect(picks()).toHaveLength(2)
    const groups = el.querySelectorAll('#prks-arg-targets [data-field="verdict"] [role="radiogroup"]')
    expect(groups).toHaveLength(2)
    groups[0]!.querySelector<HTMLInputElement>('input[value="opposes"]')!.click()
    await nextTick()
    expect(groups[0]!.querySelector('input[value="opposes"]:checked')).not.toBeNull()
    expect(groups[1]!.querySelector('input[value="opposes"]:checked')).not.toBeNull()
    picks()[1]?.click()
    await nextTick()
    expect(picks()[1]?.getAttribute('aria-busy')).toBe('true')
    expect(picks()[1]?.textContent).toContain('Choosing…')
    expect(picks()[0]?.getAttribute('aria-busy')).toBeNull()
    el.querySelectorAll<HTMLButtonElement>('[data-remove="target"]')[0]?.click()
    await nextTick()
    const remaining = picks()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.getAttribute('aria-busy')).toBe('true')
    expect(remaining[0]?.textContent).toContain('Choosing…')
    releaseArgs()
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(remaining[0]?.getAttribute('aria-busy')).toBeNull()
    expect(remaining[0]?.textContent).toContain('Second')
    expect(window.prksOpenResearchPicker).toHaveBeenCalledTimes(1)
  })

  it('keeps an unlisted verdict visible and selected in the compact list', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = async (argumentId) => ({ argument_id: argumentId })
    window.prksTabContextOwnsEntityRoute = () => true
    const el = host()
    presentArgumentDetail({
      owner: owner(), host: el, argumentId: 'A1', generation: 1,
      argument: {
        id: 'A1', name: 'Base', kind: 'argument', main_text: 'Body',
        targets: [{ type: 'position', id: 'P0', name: 'First', verdict_id: 'older' }],
        verdicts: [{ id: 'supports', label: 'Supports' }, { id: 'opposes', label: 'Opposes' }],
      },
    })
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')!.click()
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    const list = el.querySelector<HTMLSelectElement>('#prks-arg-targets select[data-field="verdict"]')!
    expect(list.value).toBe('older')
    expect([...list.options].map((option) => option.text)).toEqual(['older', 'Supports', 'Opposes'])
    list.focus()
    for (const value of ['supports', 'opposes', 'older']) {
      list.value = value
      list.dispatchEvent(new Event('change'))
      await nextTick()
      expect(document.activeElement).toBe(list)
      expect(list.value).toBe(value)
    }
  })

  it('does not add a target or source when the picker is cancelled', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = async (argumentId) => ({ argument_id: argumentId })
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOpenResearchPicker = vi.fn()
    window.fetchArguments = async () => []
    window.fetchPositions = async () => [{ id: 'P9', name: 'Picked' }]
    window.fetchWorks = async () => [{ id: 'W9', title: 'Picked work' }]
    const pane = owner()
    const el = host()
    presentBaseDetail(el, pane)
    el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(el.querySelector('#prks-arg-form')).not.toBeNull()

    el.querySelector<HTMLButtonElement>('#prks-arg-add-target')?.click()
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(window.prksOpenResearchPicker).toHaveBeenCalled()
    expect(el.querySelectorAll('[data-pick="target"]')).toHaveLength(0)
    expect(el.textContent).not.toContain('Choose…')
    const targetOpen = vi.mocked(window.prksOpenResearchPicker).mock.calls.at(-1)?.[0] as {
      onPick: (id: string, pickType: string) => void
    }
    targetOpen.onPick('P9', 'position')
    await nextTick()
    expect(el.querySelectorAll('[data-pick="target"]')).toHaveLength(1)
    expect(el.textContent).toContain('Picked')
    expect(document.activeElement).toBe(el.querySelector('#prks-arg-targets select'))
    el.querySelector<HTMLButtonElement>('[data-remove="target"]')!.click()
    await nextTick()
    expect(document.activeElement).toBe(el.querySelector('#prks-arg-add-target'))

    el.querySelector<HTMLButtonElement>('#prks-arg-add-source')?.click()
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    expect(el.querySelectorAll('[data-pick="source"]')).toHaveLength(0)
    expect(el.textContent).not.toContain('Choose a work…')
    const sourceOpen = vi.mocked(window.prksOpenResearchPicker).mock.calls.at(-1)?.[0] as {
      onPick: (id: string) => void
    }
    sourceOpen.onPick('W9')
    for (let i = 0; i < 3; i += 1) await nextTick()
    expect(el.querySelectorAll('[data-pick="source"]')).toHaveLength(1)
    expect(el.textContent).toContain('Picked work')
    const pages = el.querySelector<HTMLInputElement>('[data-field="pages"]')!
    expect(document.activeElement).toBe(pages)
    expect(pages.getAttribute('aria-describedby')).toBe(el.querySelector('[data-pick="source"]')?.id)
    el.querySelector<HTMLButtonElement>('[data-remove="source"]')!.click()
    await nextTick()
    expect(document.activeElement).toBe(el.querySelector('#prks-arg-add-source'))
  })

  it('shows the words of a cited Passage and opens its page, and the editor keeps it until another file is chosen', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = async (argumentId) => ({ argument_id: argumentId })
    const commit = vi.fn(async () => ({ id: 'A1' }))
    window.prksCommitArgumentEditorDraft = commit
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOpenPassagePage = vi.fn()
    const passage = { title: 'Introduction', quote: 'Why is there experience at all?', asset_id: 'AS-1', asset_state: 'active',
      asset_primary: true, source_sha256: 'ab', source_state: 'current', page_index_start: 3, page_index_end: 3,
      page_label_start: 'iv', page_label_end: 'iv' }
    const present = (el: HTMLElement, pane: ReturnType<typeof owner>, generation: number) => presentArgumentDetail({
      owner: pane, host: el, argumentId: 'A1', generation,
      argument: { id: 'A1', name: 'Base', kind: 'argument', main_text: '', targets: [], responses: [], mentions: [], verdicts: [],
        sources: [
          { work_id: 'W1', work_title: 'Mind', pages: '9' },
          { work_id: 'W1', work_title: 'Mind', pages: 'iv', passage_id: 'PS-1', passage },
        ] },
    })
    const pane = owner()
    const el = host()
    present(el, pane, 1)
    const quoted = el.querySelector('[data-prks-role="argument-source-passage"]')!
    expect(quoted.textContent).toContain('Why is there experience at all?')
    ;[...quoted.querySelectorAll('button')].find(({ textContent }) => textContent?.includes('Go to page'))!.click()
    expect(window.prksOpenPassagePage).toHaveBeenCalledWith('W1', 'AS-1', 3, { source_sha256: 'ab' })

    el.querySelector<HTMLButtonElement>('#prks-arg-edit')!.click()
    await vi.waitFor(() => expect(el.querySelectorAll('[data-pick="source"]')).toHaveLength(2))
    const row = () => el.querySelectorAll<HTMLButtonElement>('[data-pick="source"]')[1]!
    expect(row().textContent).toContain('Why is there experience at all?')
    window.fetchWorks = async () => [{ id: 'W9', title: 'Another' }]
    window.prksOpenResearchPicker = (options) => options.onPick('W9', 'work')
    row().click()
    await vi.waitFor(() => expect(row().textContent).toContain('Another'))
    expect(row().textContent).not.toContain('Why is there')
    el.querySelector<HTMLFormElement>('#prks-arg-form')!.requestSubmit()
    await vi.waitFor(() => expect(commit).toHaveBeenCalled())
    expect(commit).toHaveBeenCalledWith('A1', expect.objectContaining({ sources: [
      { work_id: 'W1', work_title: 'Mind', pages: '9', passage_id: '', quote: '' },
      { work_id: 'W9', work_title: 'Another', pages: '', passage_id: '', quote: '' },
    ] }), expect.anything())
    delete window.prksOpenPassagePage
  })

  it('enters edit and adds a row when randomUUID throws', async () => {
    paintHelpers()
    window.prksPrepareArgumentEdit = async (argumentId) => ({ argument_id: argumentId })
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOpenResearchPicker = vi.fn()
    window.fetchArguments = async () => []
    window.fetchPositions = async () => []
    const uuid = crypto.randomUUID.bind(crypto)
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      writable: true,
      value: () => {
        throw new TypeError('unavailable')
      },
    })
    try {
      const pane = owner()
      const el = host()
      presentArgumentDetail({
        owner: pane,
        host: el,
        argument: {
          id: 'A1',
          name: 'Base',
          kind: 'argument',
          main_text: 'Body',
          targets: [
            {
              type: 'position',
              id: 'P0',
              name: 'First',
              kind: '',
              verdict_id: 'supports',
              verdict_label: 'Supports',
            },
          ],
          sources: [{ work_id: 'W1', work_title: 'Cited', pages: '2', authors: [] }],
          responses: [],
          mentions: [],
          verdicts: [{ id: 'supports', label: 'Supports' }],
        },
        argumentId: 'A1',
        generation: 1,
      })
      el.querySelector<HTMLButtonElement>('#prks-arg-edit')?.click()
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve()
        await nextTick()
      }
      expect(el.querySelector('#prks-arg-form')).not.toBeNull()
      expect(el.textContent).toContain('First')
      expect(el.textContent).toContain('Cited')
      window.fetchWorks = async () => [{ id: 'W9', title: 'Picked work' }]
      window.fetchPositions = async () => [{ id: 'P9', name: 'Picked' }]
      el.querySelector<HTMLButtonElement>('#prks-arg-add-target')?.click()
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve()
        await nextTick()
      }
      const targetOpen = vi.mocked(window.prksOpenResearchPicker).mock.calls.at(-1)?.[0] as
        | { onPick: (id: string, pickType: string) => void }
        | undefined
      targetOpen?.onPick('P9', 'position')
      await nextTick()
      expect(el.querySelectorAll('[data-pick="target"]')).toHaveLength(2)
      expect(el.textContent).toContain('Picked')
      el.querySelector<HTMLButtonElement>('#prks-arg-add-source')?.click()
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve()
        await nextTick()
      }
      const sourceOpen = vi.mocked(window.prksOpenResearchPicker).mock.calls.at(-1)?.[0] as
        | { onPick: (id: string) => void }
        | undefined
      sourceOpen?.onPick('W9')
      for (let i = 0; i < 3; i += 1) await nextTick()
      expect(el.querySelectorAll('[data-pick="source"]')).toHaveLength(2)
      expect(el.textContent).toContain('Picked work')
    } finally {
      Object.defineProperty(crypto, 'randomUUID', {
        configurable: true,
        writable: true,
        value: uuid,
      })
    }
  })

  it('registers bridges and unmounts one owner without affecting the other', () => {
    paintHelpers()
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner('early')
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'arguments',
      owner: pane,
      host: decoy,
      items: rows,
      kind: 'all',
      generation: 1,
      shell: true,
    }
    registerArgumentsBridge(window)
    expect(el.textContent).toContain('Alienation')
    expect(decoy.textContent).not.toContain('Alienation')

    const other = owner('other')
    const otherHost = host()
    presentArgumentsIndex({ owner: other, host: otherHost, items: [rows[1]], generation: 1 })
    dismissRouteSurface(pane)
    expect(el.querySelector('[data-prks-arguments-index-view]')).toBeNull()
    expect(otherHost.textContent).toContain('Unrelated Argument')
  })
})
