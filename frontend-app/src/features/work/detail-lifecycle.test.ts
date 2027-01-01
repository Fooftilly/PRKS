import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountWorkDetail, refreshWorkHeader } from './detail-lifecycle'

type PresentCall = {
  feature: string
  fields: {
    availability: string
    workId: string
    surface: {
      kind?: string
      relSummaryParts?: unknown[]
      video?: { provider: string; providerId: string; sourceUrl: string } | null
    } | null
    attach: (() => void) | null
  }
}

const g = globalThis as Record<string, unknown>

function host(): HTMLElement {
  const node = document.createElement('div')
  document.body.appendChild(node)
  return node
}

afterEach(() => {
  document.body.innerHTML = ''
  for (const name of [
    'prksPresentVueRoute',
    'prksInferWorkSourceKind',
    'prksEffectiveWorkSync',
    'prksEffectiveWorkTags',
    'prksRefreshPendingWorkSources',
    'prksEffectiveWorkSource',
    'renderVideoViewerPane',
    'prksTabContextIsFocused',
    'updatePanelContent',
    'prksRequest',
    'prksIsAbortError',
  ]) {
    delete g[name]
  }
})

describe('mountWorkDetail', () => {
  it('captures the notes ticket before the pdf import and starts pdf from attach', async () => {
    const order: string[] = []
    const presented: PresentCall[] = []
    g.prksInferWorkSourceKind = () => 'pdf'
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      order.push('present')
      presented.push({ feature, fields })
    }
    const ctx = {
      generation: 4,
      ui: { rightPanelTab: 'details' },
      isCurrent: () => true,
      resourceTicket(generation?: number) {
        order.push('ticket:' + generation)
        return 'ticket'
      },
      setEntity() {
        order.push('entity')
      },
      domId: (name: string) => name,
    }
    const painted = await mountWorkDetail(
      ctx,
      host(),
      { id: 'w1', title: 'Paper', file_path: '/files/a.pdf' },
      { generation: 4, sourcePrepared: true, workId: 'w1' },
      async (url) => {
        order.push('import:' + url)
        return {
          initPdfViewerForWork() {
            order.push('pdf')
          },
        }
      },
    )
    expect(painted).toBe(true)
    expect(order[0]).toBe('ticket:4')
    expect(order.indexOf('ticket:4')).toBeLessThan(order.indexOf('import:/js/components/works-pdf.js'))
    expect(order.indexOf('import:/js/components/works-pdf.js')).toBeLessThan(order.indexOf('present'))
    expect(order).not.toContain('pdf')
    const fields = presented[0]?.fields
    expect(presented[0]?.feature).toBe('work')
    expect(fields?.availability).toBe('ready')
    expect(fields?.surface?.kind).toBe('pdf')
    fields?.attach?.()
    expect(order.indexOf('present')).toBeLessThan(order.indexOf('pdf'))
  })

  it.each([
    { pane: 'focused', focused: true, painted: ['notes'] },
    { pane: 'unfocused', focused: false, painted: [] },
  ])('fills the shared right panel only from the focused pane ($pane)', async ({ focused, painted }) => {
    const presented: PresentCall[] = []
    const panels: unknown[] = []
    const shown: unknown[] = []
    g.prksInferWorkSourceKind = () => 'none'
    g.prksTabContextIsFocused = () => focused
    g.updatePanelContent = (tab: unknown) => {
      panels.push(tab)
    }
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      presented.push({ feature, fields })
    }
    const work = { id: 'w1', title: 'Paper' }
    await mountWorkDetail(
      {
        generation: 1,
        ui: { rightPanelTab: 'notes' },
        isCurrent: () => true,
        setEntity: (type: string, value: unknown) => {
          shown.push([type, value])
        },
      },
      host(),
      work,
      { generation: 1, workId: 'w1' },
    )
    presented[0]?.fields.attach?.()
    expect(panels).toEqual(painted)
    expect(shown).toEqual([['work', work]])
  })

  it('keeps the header on the current Work until the page moves on', async () => {
    const presented: PresentCall[] = []
    let current = true
    g.prksInferWorkSourceKind = () => 'none'
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      presented.push({ feature, fields })
    }
    g.prksEffectiveWorkSync = (work: object) => ({ ...work, title: 'Renamed here', quote_permission: 'Only without the name' })
    let tagEdits: object | null = null
    const ctx = {
      generation: 1,
      ui: null,
      isCurrent: () => current,
      setEntity() {},
      domId: (name: string) => name,
      getResource: (name: string) => (name === 'workTagEditor' ? tagEdits : null),
    }
    const work = { id: 'w1', title: 'Paper', folder_id: 'F1', folder_title: 'Old shelf' }
    await mountWorkDetail(ctx, host(), work, { generation: 1, sourcePrepared: true, workId: 'w1' })
    const surface = presented[0]!.fields.surface!
    const moved = { ...work, folder_id: 'F2', folder_title: 'New shelf', tags: [{}] }

    expect(surface).toMatchObject({ title: 'Renamed here', permission: 'Only without the name' })
    refreshWorkHeader(ctx, { ...moved, id: 'w2' })
    expect(surface.relSummaryParts?.[0]).toMatchObject({ text: 'Old shelf' })
    refreshWorkHeader(ctx, moved)
    expect(surface).toMatchObject({ title: 'Renamed here' })
    expect(surface.relSummaryParts).toEqual([{ text: 'New shelf', href: '#/folders/F2' }, null, null, '1 tag'])
    g.prksEffectiveWorkTags = (shown: { tags: object[] }, operations: object[]) => [...shown.tags, ...operations]
    tagEdits = { workId: 'w1', operations: [{}] }
    refreshWorkHeader(ctx, moved)
    expect(surface.relSummaryParts?.[3]).toBe('2 tags')
    current = false
    refreshWorkHeader(ctx, work)
    expect(surface.relSummaryParts?.[0]).toMatchObject({ text: 'New shelf' })
  })

  it('does not present after the generation moves during the viewer import', async () => {
    let current = true
    const presented: unknown[] = []
    g.prksInferWorkSourceKind = () => 'pdf'
    g.prksPresentVueRoute = () => {
      presented.push('present')
    }
    const ctx = {
      generation: 1,
      ui: {},
      isCurrent: () => current,
      resourceTicket: () => 'ticket',
      setEntity() {},
      domId: (name: string) => name,
    }
    const painted = await mountWorkDetail(
      ctx,
      host(),
      { id: 'w1', file_path: '/files/a.pdf', title: 'A' },
      { generation: 1, workId: 'w1', sourcePrepared: true },
      async () => {
        current = false
        return {}
      },
    )
    expect(painted).toBe(false)
    expect(presented).toEqual([])
  })

  it('paints not-found without importing a viewer', async () => {
    const presented: PresentCall[] = []
    let imported = false
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      presented.push({ feature, fields })
    }
    const ctx = {
      generation: 2,
      ui: {},
      isCurrent: () => true,
      resourceTicket: () => 'ticket',
    }
    const painted = await mountWorkDetail(
      ctx,
      host(),
      null,
      { generation: 2, workId: 'gone' },
      async () => {
        imported = true
        return {}
      },
    )
    expect(painted).toBe(true)
    expect(imported).toBe(false)
    expect(presented[0]?.fields.availability).toBe('not-found')
    expect(presented[0]?.fields.workId).toBe('gone')
    expect(presented[0]?.fields.attach).toBeNull()
  })

  it('skips the video source refresh when the route already prepared it', async () => {
    const order: string[] = []
    const presented: PresentCall[] = []
    g.prksInferWorkSourceKind = () => 'video'
    g.prksRefreshPendingWorkSources = async () => {
      order.push('refresh')
    }
    g.renderVideoViewerPane = () => {
      order.push('video-html')
      return '<iframe src="https://evil.example/"></iframe>'
    }
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      order.push('present')
      presented.push({ feature, fields })
    }
    const ctx = {
      generation: 1,
      ui: {},
      isCurrent: () => true,
      resourceTicket: () => 'ticket',
      setEntity() {},
      domId: (name: string) => name,
    }
    await mountWorkDetail(
      ctx,
      host(),
      {
        id: 'v1',
        title: 'Talk',
        provider: 'youtube',
        provider_id: 'abcdefghijk',
        source_url: 'https://www.youtube.com/watch?v=abcdefghijk',
      },
      { generation: 1, workId: 'v1', sourcePrepared: true },
      async (url) => {
        order.push(url)
        return {}
      },
    )
    expect(order).not.toContain('refresh')
    expect(order).not.toContain('video-html')
    expect(order).not.toContain('/js/components/works-video.js')
    expect(order).toEqual(['present'])
    expect(presented[0]?.fields.surface?.kind).toBe('video')
    expect(presented[0]?.fields.surface?.video).toEqual({
      provider: 'youtube',
      providerId: 'abcdefghijk',
      sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    })
  })

  it('shows and holds the effective video source, credits its author, and does not load a classic viewer', async () => {
    const order: string[] = []
    const presented: PresentCall[] = []
    g.prksInferWorkSourceKind = () => 'video'
    g.prksRefreshPendingWorkSources = async () => {
      order.push('refresh')
    }
    g.prksEffectiveWorkSource = (work: Record<string, unknown>) => ({
      ...work,
      provider: 'youtube',
      provider_id: 'abcdefghijk',
      source_url: 'https://youtu.be/abcdefghijk',
    })
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      order.push('present')
      presented.push({ feature, fields })
    }
    const setEntity = vi.fn()
    const ctx = {
      generation: 1,
      ui: {},
      isCurrent: () => true,
      resourceTicket: () => 'ticket',
      setEntity,
      domId: (name: string) => name,
    }
    await mountWorkDetail(
      ctx,
      host(),
      { id: 'v1', title: 'Talk', author_text: 'Ana Lee', file_path: '/files/talk.mp4', source_url: 'https://evil.example/old' },
      { generation: 1, workId: 'v1' },
      async (url) => {
        order.push(url)
        return {}
      },
    )
    expect(order).toEqual(['refresh', 'present'])
    expect(presented[0]?.fields.surface?.video).toEqual({
      provider: 'youtube',
      providerId: 'abcdefghijk',
      sourceUrl: 'https://youtu.be/abcdefghijk',
    })
    expect(presented[0]?.fields.surface?.relSummaryParts).toContain('Author: Ana Lee')
    expect(setEntity).toHaveBeenCalledExactlyOnceWith('work', expect.objectContaining({ id: 'v1', provider: 'youtube' }))
  })

  it('logs related-folder load failures with the caught error and suppresses aborts', async () => {
    const presented: PresentCall[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    g.prksInferWorkSourceKind = () => 'pdf'
    g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, feature: string, fields: PresentCall['fields']) => {
      presented.push({ feature, fields })
    }
    g.prksIsAbortError = (err: unknown) =>
      !!(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError')
    const ctx = {
      generation: 1,
      ui: {},
      isCurrent: () => true,
      resourceTicket: () => 'ticket',
      setEntity() {},
      setTimer() {},
      query: () => null,
      domId: (name: string) => name,
    }
    try {
      const networkErr = new Error('related folders network')
      g.prksRequest = () => Promise.reject(networkErr)
      await mountWorkDetail(
        ctx,
        host(),
        { id: 'w1', title: 'Paper', file_path: '/files/a.pdf' },
        { generation: 1, sourcePrepared: true, workId: 'w1' },
        async () => ({ initPdfViewerForWork() {} }),
      )
      presented[0]?.fields.attach?.()
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith('related folders fetch failed', networkErr)
      })

      errorSpy.mockClear()
      const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
      g.prksRequest = () => Promise.reject(abortErr)
      presented[0]?.fields.attach?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})
