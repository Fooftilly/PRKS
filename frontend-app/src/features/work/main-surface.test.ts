import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import type { WorkMainSurfaceModel } from './main-surface'
import { expectPlaceInFile } from '../places/open'
import { takePlayerSites } from '../player-sites/sites'
import { allowPlayer } from './allowed-players'
import { VIDEO_IFRAME_ALLOW, VIDEO_IFRAME_TITLE, type WorkVideoSource } from './video-embed'
import { presentWorkDetail, resetWorkDetailSessionForTests } from './session'
import {
  dismissWorkResearchNotes,
  presentWorkResearchNotes,
  readyWorkResearchNotes,
  resetWorkResearchNotesForTests,
} from './research-note-session'

type WorkCtx = {
  tabId: string
  generation: number
  destroyed: boolean
  ui: object
  root: HTMLElement
  domId: (name: string) => string
  setEntity: (type: string, value: { id: string } | null) => void
  getEntity: (type: string) => { id: string } | null
  isCurrent: (generation: number) => boolean
  getResource: (name: string) => unknown
  resourceTicket: () => unknown
  registerResource: (
    ticket: unknown,
    registration: { kind: string; value: unknown; suspendable: boolean; dispose: () => void },
  ) => string
  beginRoute: (route: { name: string; params: { workId: string } }) => number
}

type SurfaceWindow = {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => WorkCtx
  prksDestroyAllTabContexts: () => void
  prksDestroyTabContext: (tabId: string) => void
}

const surfaceWindow = window as unknown as SurfaceWindow

function mount(tabId: string): WorkCtx {
  const host = document.createElement('div')
  document.body.appendChild(host)
  surfaceWindow.prksMountTabContext(tabId, host)
  return surfaceWindow.prksGetTabContext(tabId)
}

function surface(ctx: WorkCtx, over: Partial<WorkMainSurfaceModel> = {}): WorkMainSurfaceModel {
  return {
    workId: 'work-a',
    generation: ctx.generation,
    kind: 'empty',
    hasFile: false,
    sound: null,
    pictures: null,
    book: null,
    dated: '',
    permission: '',
    paper: '',
    webPage: '',
    showHeader: true,
    title: 'Lecture',
    docType: 'online',
    relSummaryParts: ['Folder'],
    video: null,
    ...over,
  }
}

function paintSurface(ctx: WorkCtx, model: WorkMainSurfaceModel, attach?: () => void) {
  return presentWorkDetail({
    owner: ctx,
    host: ctx.root,
    availability: 'ready',
    workId: model.workId,
    generation: typeof model.generation === 'number' ? model.generation : ctx.generation,
    shell: true,
    surface: model,
    attach,
  })
}

beforeAll(() => {
  surfaceWindow.eval(ownerResourceSource)
  surfaceWindow.eval(tabContextSource)
})

afterEach(() => {
  resetWorkDetailSessionForTests()
  resetWorkResearchNotesForTests()
  surfaceWindow.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('work main surface', () => {
  beforeEach(() => {
    allowPlayer('youtube', true)
    takePlayerSites({ off: [], added: [] })
  })
  it('paints a YouTube embed from the typed source and keeps the header', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    const video: WorkVideoSource = {
      provider: 'youtube',
      providerId: 'abcdefghijk',
      sourceUrl: 'javascript:alert(1)',
    }
    expect(paintSurface(ctx, surface(ctx, {
      kind: 'video',
      title: 'A & B',
      video,
    }))).toBe(true)
    const frame = ctx.root.querySelector('iframe')
    expect(frame?.getAttribute('src')).toBe(`https://www.youtube.com/embed/abcdefghijk?enablejsapi=1&origin=${encodeURIComponent(location.origin)}`)
    expect(frame?.getAttribute('allow')).toBe(VIDEO_IFRAME_ALLOW)
    expect(frame?.getAttribute('title')).toBe(VIDEO_IFRAME_TITLE())
    expect(frame?.hasAttribute('allowfullscreen')).toBe(true)
    expect(frame?.hasAttribute('srcdoc')).toBe(false)
    expect(frame?.closest('.work-pdf-pane')).toBeTruthy()
    expect(frame?.closest('.prks-work-video-frame')).toBeTruthy()
    for (const anchor of ctx.root.querySelectorAll('a')) {
      const protocol = new URL(anchor.getAttribute('href') || '', 'https://prks.invalid').protocol
      expect(protocol === 'http:' || protocol === 'https:').toBe(true)
    }
    expect(ctx.root.querySelector('.work-viewer-host')).toBeNull()
    expect(ctx.root.querySelector('.page-header--work-title')?.textContent).toBe('A & B')
    const original = ctx.root.querySelector('.page-header--work a.work-video-original')
    expect(original?.getAttribute('href')).toBe('https://www.youtube.com/watch?v=abcdefghijk')
    expect(original?.getAttribute('target')).toBe('_blank')
    expect(original?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(original?.textContent).toBe('Open on YouTube (new tab)')
    expect(ctx.root.querySelector('[data-prks-role="work-header-doc-type"].prks-doc-type')?.textContent).toBe('online')
    expect(ctx.root.querySelector('.prks-rel-summary')?.textContent).toBe('Folder')
    expect(ctx.root.querySelector('[data-prks-role="work-research-notes-anchor"]')).toBeInstanceOf(HTMLElement)
    expect(ctx.root.querySelector('.work-split-handle')).toBeInstanceOf(HTMLElement)
  })

  it('links an ordinary URL and omits an unsafe one', () => {
    const linked = mount('linked')
    linked.setEntity('work', { id: 'work-a' })
    expect(paintSurface(linked, surface(linked, {
      kind: 'video',
      video: { provider: 'youtube', providerId: '', sourceUrl: 'https://example.test/talk' },
    }))).toBe(true)
    const link = linked.root.querySelector('a')
    expect(linked.root.querySelector('iframe')).toBeNull()
    expect(link?.getAttribute('href')).toBe('https://example.test/talk')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toBe('noopener')
    expect(link?.textContent).toBe('Open link')
    expect(linked.root.querySelector('.work-pdf-empty')?.textContent).toBe('No embeddable video URL. Open link')

    const unsafe = mount('unsafe')
    unsafe.setEntity('work', { id: 'work-a' })
    expect(paintSurface(unsafe, surface(unsafe, {
      kind: 'video',
      video: { provider: 'youtube', providerId: 'abc" onload="1', sourceUrl: 'javascript:alert(1)' },
    }))).toBe(true)
    expect(unsafe.root.querySelector('iframe')).toBeNull()
    expect(unsafe.root.querySelector('a')).toBeNull()
    expect(unsafe.root.querySelector('.work-pdf-empty')?.textContent).toBe('No embeddable video URL.')
  })

  it.each([
    ['https://tube.example.org/w/abc', ['The player of tube.example.org starts each video from the beginning. Go to 0:09 in the player.']],
    ['https://example.org/article', ['The file has no video or sound now. PRKS opened the file.']],
  ])('tells what a link to a time finds at %s', async (webPage, said) => {
    const alert = vi.fn()
    window.prksAlertMessage = alert
    takePlayerSites({ off: [], added: [{
      id: 'site-1', host: 'tube.example.org', playerHost: 'tube.example.org', pageForms: ['/w/{id}'], peertube: true, ownNetwork: false, enabled: true,
    }] })
    const ctx = mount('main')
    ctx.beginRoute({ name: 'work', params: { workId: 'work-a' } })
    ctx.setEntity('work', { id: 'work-a' })
    const link = document.createElement('a')
    link.href = '#/works/work-a'
    link.dataset.prksPlace = 't=9'
    expectPlaceInFile(link, 'main')
    paintSurface(ctx, surface(ctx, { webPage }))
    await nextTick()
    expect(alert.mock.calls.map(([text]) => text)).toEqual(said)
    delete window.prksAlertMessage
  })

  it('replaces the route loading placeholder and keeps the PDF host on the next paint', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    ctx.root.innerHTML = [
      '<div class="prks-page-header page-header"><h2 class="prks-page-title">File</h2></div>',
      '<div class="prks-route-loading" role="status"><p class="meta-row">Loading view...</p></div>',
    ].join('')
    ctx.root.setAttribute('aria-busy', 'true')
    expect(paintSurface(ctx, surface(ctx, {
      kind: 'pdf',
      hasFile: true,
      showHeader: false,
    }))).toBe(true)
    expect(ctx.root.querySelector('.prks-route-loading')).toBeNull()
    expect(ctx.root.getAttribute('aria-busy')).toBeNull()
    const host = ctx.root.querySelector('[data-prks-role="pdf-viewer"]')
    expect(host).toBeInstanceOf(HTMLElement)
    expect(paintSurface(ctx, surface(ctx, {
      kind: 'pdf',
      hasFile: true,
      showHeader: false,
    }))).toBe(true)
    expect(ctx.root.querySelector('[data-prks-role="pdf-viewer"]')).toBe(host)
    expect(ctx.root.querySelectorAll('.prks-route-loading')).toHaveLength(0)
  })

  it('exposes an empty PDF host and omits the page header', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    expect(paintSurface(ctx, surface(ctx, {
      kind: 'pdf',
      hasFile: true,
      showHeader: false,
    }))).toBe(true)
    expect(ctx.root.querySelector('[data-prks-role="pdf-viewer"]')).toBeInstanceOf(HTMLElement)
    expect(ctx.root.querySelector('[data-prks-role="pdf-annotation-popup-host"]')).toBeInstanceOf(HTMLElement)
    expect(ctx.root.querySelector('iframe')).toBeNull()
    expect(ctx.root.querySelector('.page-header--work')).toBeNull()
    expect(ctx.root.querySelector('[data-prks-work-pdf-empty]')).toBeNull()
  })

  it.each(['pdf', 'empty'] as const)('offers to add a PDF to a %s Work without a file', (kind) => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    paintSurface(ctx, surface(ctx, { kind, hasFile: false, showHeader: true, title: 'Loose note' }))
    expect(ctx.root.querySelector('[data-prks-role="pdf-viewer"]')).toBeNull()
    expect(ctx.root.querySelector('[data-prks-work-pdf-empty] h2')?.textContent).toBe('No PDF yet')
    expect(ctx.root.querySelector('.page-header--work-title')?.textContent).toBe('Loose note')
  })

  it('shows what stands in place of the PDF, and the PDF again', async () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    paintSurface(ctx, surface(ctx, { kind: 'pdf', hasFile: true }))
    const tell = async (detail: object | null) => {
      ctx.root.querySelector('.work-pdf-pane')!.dispatchEvent(new CustomEvent('prks-pdf-problem', { detail }))
      await nextTick()
    }
    await tell({ kind: 'damaged', file: '/api/assets/a/content' })
    expect(ctx.root.querySelector('[data-prks-pdf-problem="damaged"] h2')?.textContent).toBe('This PDF is damaged')
    expect(ctx.root.querySelector('[data-prks-role="pdf-viewer"]')).not.toBeNull()
    await tell(null)
    expect(ctx.root.querySelector('[data-prks-pdf-problem]')).toBeNull()
  })

  it('keeps Main and Secondary shells mounted at the same time', () => {
    const main = mount('main')
    const side = mount('side')
    main.setEntity('work', { id: 'work-a' })
    side.setEntity('work', { id: 'work-b' })
    expect(paintSurface(main, surface(main, {
      kind: 'video',
      title: 'Main',
      video: { provider: 'youtube', providerId: 'mainvideo01', sourceUrl: '' },
    }))).toBe(true)
    expect(paintSurface(side, surface(side, {
      workId: 'work-b',
      kind: 'empty',
      title: 'Side',
    }))).toBe(true)
    expect(main.root.querySelector('iframe')?.getAttribute('src')).toContain('mainvideo01')
    expect(side.root.querySelector('iframe')).toBeNull()
    expect(side.root.querySelector('.page-header--work-title')?.textContent).toBe('Side')
    expect(main.root.querySelector('.page-header--work-title')?.textContent).toBe('Main')
  })

  it('does not paint after the owner generation changes', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    expect(paintSurface(ctx, surface(ctx, {
      kind: 'video',
      video: { provider: 'youtube', providerId: 'keptvideo01', sourceUrl: '' },
    }))).toBe(true)
    const opened = ctx.generation
    ctx.beginRoute({ name: 'work', params: { workId: 'work-b' } })
    ctx.setEntity('work', { id: 'work-b' })
    expect(paintSurface(ctx, surface(ctx, {
      workId: 'work-b',
      generation: opened,
      kind: 'empty',
      title: 'Replaced',
    }))).toBe(false)
    expect(ctx.root.querySelector('.page-header--work-title')).toBeNull()
    expect(ctx.root.querySelector('iframe')).toBeNull()
  })

  it('runs attach only after the shell is in the host', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    let sawShell = false
    expect(paintSurface(ctx, surface(ctx), () => {
      sawShell = ctx.root.querySelector('.work-detail') instanceof HTMLElement
    })).toBe(true)
    expect(sawShell).toBe(true)
  })

  it('paints File not found without a shell or attach', () => {
    const ctx = mount('main')
    let attached = false
    expect(presentWorkDetail({
      owner: ctx,
      host: ctx.root,
      availability: 'not-found',
      workId: 'missing',
      generation: ctx.generation,
      surface: null,
      attach: () => { attached = true },
    })).toBe(true)
    expect(attached).toBe(false)
    expect(ctx.root.querySelector('[data-prks-page-state="missing"]')?.textContent).toContain('File not found')
    expect(ctx.root.querySelector('.work-detail')).toBeNull()
  })

  it('does not paint for a different Work than the one installed', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    expect(paintSurface(ctx, surface(ctx, { workId: 'work-b' }))).toBe(false)
    expect(ctx.root.querySelector('.work-workspace')).toBeNull()
  })

  it('leaves a Research Notes anchor the notes pane can take over', async () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    expect(paintSurface(ctx, surface(ctx, { kind: 'empty' }))).toBe(true)
    const handle = ctx.root.querySelector('.work-split-handle')
    expect(handle?.getAttribute('role')).toBe('separator')
    expect(handle?.getAttribute('tabindex')).toBe('0')
    expect(handle?.hasAttribute('aria-orientation')).toBe(false)
    expect(handle?.hasAttribute('aria-valuemin')).toBe(false)
    expect(handle?.hasAttribute('aria-valuemax')).toBe(false)
    expect(handle?.hasAttribute('aria-valuenow')).toBe(false)
    expect(ctx.root.querySelector('textarea')).toBeNull()
    const notesEditorId = `${ctx.domId('work-notes-editor-region')}-field`
    const editorStatus = () => ctx.root.querySelector('[data-prks-role="editor-status"]')
    expect(presentWorkResearchNotes(ctx, { id: 'work-a' })).toBe(true)
    expect(await readyWorkResearchNotes(ctx, 'Kept buffer', () => {})).toBe(true)
    expect(ctx.root.querySelector(`label[for="${notesEditorId}"]`)?.textContent).toBe('File notes')
    const field = ctx.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement
    expect(editorStatus()?.getAttribute('role')).toBe('status')
    expect(field.value).toBe('Kept buffer')
    expect(field.closest('[data-prks-role="work-research-notes-anchor"]')).toBeTruthy()
    expect(ctx.root.querySelectorAll('.work-notes-pane')).toHaveLength(1)
  })

  it('disposes Research Notes and the PDF runtime before the shell on route teardown and tab destroy', async () => {
    async function openPair(mainId: string, sideId: string) {
      const main = mount(mainId)
      const side = mount(sideId)
      main.setEntity('work', { id: 'work-a' })
      side.setEntity('work', { id: 'work-b' })
      const paint = async (ctx: WorkCtx, workId: string) => {
        expect(paintSurface(ctx, surface(ctx, {
          workId,
          kind: 'pdf',
          hasFile: true,
          showHeader: false,
        }))).toBe(true)
        expect(presentWorkResearchNotes(ctx, { id: workId })).toBe(true)
        expect(await readyWorkResearchNotes(ctx, `${workId} notes`, () => {})).toBe(true)
      }
      await paint(main, 'work-a')
      await paint(side, 'work-b')
      return { main, side }
    }

    function watchChildren(ctx: WorkCtx, log: string[]) {
      const host = ctx.root.querySelector('[data-prks-role="pdf-viewer"]') as HTMLElement
      const anchor = ctx.root.querySelector('[data-prks-role="work-research-notes-anchor"]') as HTMLElement
      const runtime = {
        destroy() {
          log.push(host.isConnected ? 'pdf-connected' : 'pdf-detached')
        },
      }
      ctx.registerResource(ctx.resourceTicket(), { kind: 'pdf', value: runtime, suspendable: true, dispose: () => runtime.destroy() })
      const notes = {
        destroy() {
          log.push('easymde')
        },
      }
      ctx.registerResource(ctx.resourceTicket(), {
        kind: 'workNotes',
        value: notes,
        suspendable: true,
        dispose: () => {
          log.push(anchor.isConnected ? 'notes-connected' : 'notes-detached')
          notes.destroy()
          dismissWorkResearchNotes(ctx)
          log.push(anchor.querySelector('.work-notes-pane') ? 'notes-vue-mounted' : 'notes-vue-unmounted')
          log.push(ctx.root.querySelector('.work-workspace') ? 'shell-present' : 'shell-gone')
          log.push(host.isConnected ? 'pdf-host-connected' : 'pdf-host-detached')
        },
      })
      return { host }
    }

    async function expectMainTeardownLeavesSide(trigger: 'route' | 'destroy') {
      const mainId = trigger === 'route' ? 'main-route' : 'main-destroy'
      const sideId = trigger === 'route' ? 'side-route' : 'side-destroy'
      const { main, side } = await openPair(mainId, sideId)
      const mainLog: string[] = []
      const sideLog: string[] = []
      const { host } = watchChildren(main, mainLog)
      watchChildren(side, sideLog)
      const sideHost = side.root.querySelector('[data-prks-role="pdf-viewer"]')
      const sideNotes = side.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement
      const mainRoot = main.root
      expect(main.getResource('workMainSurface')).toBeUndefined()
      if (trigger === 'route') {
        main.beginRoute({ name: 'work', params: { workId: 'work-b' } })
      } else {
        surfaceWindow.prksDestroyTabContext(mainId)
      }
      expect(mainLog).toEqual([
        'pdf-connected',
        'notes-connected',
        'easymde',
        'notes-vue-unmounted',
        'shell-present',
        'pdf-host-connected',
      ])
      expect(sideLog).toEqual([])
      expect(mainRoot.querySelector('.work-workspace')).toBeNull()
      expect(host.isConnected).toBe(false)
      expect(side.root.querySelector('.work-workspace')).toBe(sideHost?.closest('.work-workspace'))
      expect(sideHost?.isConnected).toBe(true)
      expect(sideNotes.isConnected).toBe(true)
      expect(sideNotes.value).toBe('work-b notes')
    }

    await expectMainTeardownLeavesSide('route')
    await expectMainTeardownLeavesSide('destroy')
  })
})
