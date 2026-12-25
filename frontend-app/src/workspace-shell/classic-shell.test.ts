/** The classic half of the workspace shell: links, tab strip upkeep and the overlays, with real DOM events. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18nSource from '../../../frontend/js/i18n.js?raw'
import navigationSource from '../../../frontend/js/navigation.js?raw'
import ownerResourceSource from '../../../frontend/js/owner-resource.js?raw'
import routeModelSource from '../../../frontend/js/route-model.js?raw'
import tabContextSource from '../../../frontend/js/tab-context.js?raw'
import tabLeaveSource from '../../../frontend/js/tab-leave.js?raw'
import uiSource from '../../../frontend/js/ui.js?raw'
import workspaceModelSource from '../../../frontend/js/workspace-model.js?raw'
import workspaceOverviewSource from '../../../frontend/js/workspace-overview.js?raw'
import workspaceTabsSource from '../../../frontend/js/workspace-tabs.js?raw'
import workspaceTreeSource from '../../../frontend/js/workspace-tree.js?raw'

type Snapshot = { tabs: { id: string; route: string }[]; mainTabId: string; focusedTabId: string }
const page = window as unknown as {
  eval: (code: string) => void
  handleRoute: (options?: unknown) => Promise<void>
  prksEnsureTabContext: (tabId: string) => unknown
  prksWorkspaceInit: () => void
  prksWorkspaceSnapshot: () => Snapshot
  prksWorkspaceApplyShellDomEffects: (rendered: { state: Snapshot; visualTiled: boolean }) => void
  prksSyncDenseWorkspaceShell: (tiled: boolean) => void
  prksOpenRightPanelOverlay: () => void
  prksWorkspaceOverviewOpen: (opener?: Element) => void
}
const byId = (id: string) => document.getElementById(id)!
const settled = () => new Promise((resolve) => { setTimeout(resolve, 20) })

beforeAll(() => {
  document.body.innerHTML = `
    <div id="app-container"><div id="prks-overlay-backdrop" class="hidden"></div></div>
    <div id="links"></div>
    <div id="prks-workspace-tabs"></div>
    <button id="prks-workspace-tab-overflow" hidden></button>
    <button id="prks-workspace-overview-btn"></button>
    <button id="palette"></button>`
  history.replaceState(null, '', '#/folders')
  for (const source of [i18nSource, routeModelSource, navigationSource, ownerResourceSource, tabContextSource,
    tabLeaveSource, workspaceModelSource, workspaceTreeSource, workspaceTabsSource, workspaceOverviewSource, uiSource]) page.eval(source)
  page.handleRoute = () => Promise.resolve()
  page.prksWorkspaceInit()
  page.prksEnsureTabContext(page.prksWorkspaceSnapshot().mainTabId)
})

afterEach(() => { vi.restoreAllMocks() })

describe('a link in the page', () => {
  function link(attributes = '') {
    byId('links').innerHTML = `<a href="#/people" ${attributes}>People</a>`
    return document.querySelector('#links a')!
  }

  function press(target: Element, type = 'click', button = 0) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button })
    target.dispatchEvent(event)
    return event
  }

  function mainRoute() {
    const { tabs, mainTabId } = page.prksWorkspaceSnapshot()
    return tabs.find((tab) => tab.id === mainTabId)?.route
  }

  it.each([['click', 0], ['auxclick', 1]])('that its component disabled is left to that component (%s)', async (type, button) => {
    const before = page.prksWorkspaceSnapshot().tabs
    const own = vi.fn((event: Event) => {
      const alreadyCanceled = event.defaultPrevented
      event.preventDefault()
      return alreadyCanceled
    })
    const disabled = link('aria-disabled="true"')
    disabled.addEventListener(type, own)
    press(disabled, type, button)
    expect(own).toHaveBeenCalledOnce()
    expect(own).toHaveReturnedWith(false)
    await settled()
    expect(page.prksWorkspaceSnapshot().tabs).toEqual(before)
  })

  it('opens in a new tab with the middle button and in its own tab with a click', async () => {
    const count = page.prksWorkspaceSnapshot().tabs.length
    expect(press(link(), 'auxclick', 1).defaultPrevented).toBe(true)
    await settled()
    expect(page.prksWorkspaceSnapshot().tabs).toHaveLength(count + 1)
    expect(mainRoute()).toBe('#/folders')
    expect(press(link()).defaultPrevented).toBe(true)
    await settled()
    expect(mainRoute()).toBe('#/people')
  })
})

describe('a repaint of the tab strip', () => {
  const commit = () => page.prksWorkspaceApplyShellDomEffects({ state: page.prksWorkspaceSnapshot(), visualTiled: false })

  beforeEach(() => {
    byId('prks-workspace-tabs').innerHTML = ['a', 'b'].map((id) => `
      <div class="prks-workspace-tab" data-tab-id="${id}">
        <button class="prks-workspace-tab__activate" tabindex="-1"></button>
        <button class="prks-workspace-tab__split" tabindex="-1"></button>
        <button class="prks-workspace-tab__close" tabindex="-1"></button>
      </div>`).join('')
  })

  it('shows the list button only while tabs do not fit', () => {
    const list = byId('prks-workspace-tabs')
    vi.spyOn(list, 'clientWidth', 'get').mockReturnValue(100)
    const width = vi.spyOn(list, 'scrollWidth', 'get').mockReturnValue(300)
    commit()
    expect(byId('prks-workspace-tab-overflow').hidden).toBe(false)
    width.mockReturnValue(100)
    commit()
    expect(byId('prks-workspace-tab-overflow').hidden).toBe(true)
  })

  it('keeps the actions of the focused tab in the tab order, and of no other tab', () => {
    document.querySelector<HTMLElement>('[data-tab-id="b"] .prks-workspace-tab__activate')!.focus()
    commit()
    const reachable = [...document.querySelectorAll<HTMLElement>('.prks-workspace-tab__split, .prks-workspace-tab__close')]
      .filter((button) => button.tabIndex === 0)
    expect(reachable.map((button) => button.parentElement!.dataset.tabId)).toEqual(['b', 'b'])
  })
})

describe('the tiled shell', () => {
  function screen(small: boolean) {
    window.matchMedia = ((query: string) => ({ matches: small, media: query, addEventListener() {}, removeEventListener() {} })) as never
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: small ? 400 : 1600 })
  }

  it('closes its Details overlay when the split ends', () => {
    screen(false)
    page.prksSyncDenseWorkspaceShell(true)
    page.prksOpenRightPanelOverlay()
    expect(byId('app-container').classList).toContain('app-container--tiled')
    expect(document.body.classList).toContain('prks-right-panel-open')
    page.prksSyncDenseWorkspaceShell(false)
    expect(document.body.classList).not.toContain('prks-right-panel-open')
  })

  it('is not used on a small screen', () => {
    screen(true)
    page.prksSyncDenseWorkspaceShell(true)
    expect(byId('app-container').classList).not.toContain('app-container--tiled')
  })
})

describe('the workspace overview', () => {
  const key = (name: string, shiftKey = false) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true }))
  }

  beforeEach(() => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callback(0); return 0 })
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
  })

  it.each([
    ['the control that opened it', 'palette', 'prks-workspace-overview-btn'],
    ['the control that had it', undefined, 'palette'],
  ])('gives the focus back to %s', (_name, opener, focused) => {
    byId(focused).focus()
    page.prksWorkspaceOverviewOpen(opener ? byId(opener) : undefined)
    expect(byId('prks-workspace-overview').contains(document.activeElement)).toBe(true)
    key('Escape')
    expect(byId('prks-workspace-overview').hidden).toBe(true)
    expect(document.activeElement).toBe(byId('palette'))
  })

  it('keeps Tab inside the dialog', () => {
    page.prksWorkspaceOverviewOpen(byId('palette'))
    const dialog = byId('prks-workspace-overview')
    const first = document.activeElement
    key('Tab', true)
    const last = document.activeElement
    expect(last).not.toBe(first)
    expect(dialog.contains(last)).toBe(true)
    key('Tab')
    expect(document.activeElement).toBe(first)
    byId('palette').focus()
    key('Tab')
    expect(document.activeElement).toBe(first)
    key('Escape')
  })
})
