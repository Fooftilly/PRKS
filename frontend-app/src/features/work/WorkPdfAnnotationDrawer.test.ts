import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import ModalHost from '../../modal/ModalHost.vue'
import splitSource from '../../../../frontend/js/workspace-split.js?raw'
import runtimeSource from '../../../../frontend/js/pdf-work-runtime.js?raw'
import '../../../../frontend/js/research-links.js'
import WorkPdfAnnotationDrawer from './WorkPdfAnnotationDrawer.vue'

const state = {
  open: true,
  epoch: 1,
  viewerToken: 4,
  selectedId: 'ann-a',
  status: '1 annotation',
  published: true,
  generation: 3,
  items: [
    {
      id: 'ann-a',
      index: 0,
      text: 'Highlight',
      comment: 'note',
      pageLabel: 'Page 1',
      pageIndex: 0,
      wikiLink: '[[pdf:ann-a|Highlight]]',
      metadataLabels: ['Topic'],
    },
  ],
}

function installDrawerLocales() {
  const runtime = createI18nRuntime({
    catalogs: {
      en: bundledCatalogs().en!,
      de: {
        work: { annotations: { delete: 'Löschen', copyLink: 'Link kopieren' } },
        common: { status: { copied: 'Kopiert', copyFailed: 'Kopieren fehlgeschlagen' } },
      },
    },
    locales: [
      { code: 'en', nativeName: 'English', dir: 'ltr' },
      { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
    ],
    storage: null,
    languages: () => ['en'],
  })
  vi.stubGlobal('prksI18n', runtime)
  installLocaleReactivity(runtime)
  return runtime
}

afterEach(() => {
  // jsdom queues its rendering update on the faked setTimeout; dropping that
  // timer would stop every later requestAnimationFrame in this file.
  if (vi.isFakeTimers()) vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('annotation drawer', () => {
  const mounted: Array<{ unmount: () => void }> = []

  beforeAll(() => {
    window.eval(splitSource)
    window.eval(runtimeSource)
  })

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    document.body.classList.remove('prks-resizing-split')
  })

  it('paints a published row and forwards the open generation', async () => {
    const jumps: Array<{ id: string; epoch: number; viewerToken: number; generation: number }> = []
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state,
        tabId: 'tab-a',
        onClose: () => {},
        onJump: (id, ticket) => {
          jumps.push({ id, ...ticket })
        },
        onEdit: () => {},
        onDelete: () => {},
        onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    const drawer = wrapper.get('[data-prks-role="pdf-annotation-drawer"]')
    expect(drawer.attributes('data-prks-list-published')).toBe('true')
    expect(wrapper.get('.annotation-row').attributes('data-selected')).toBe('true')
    expect(wrapper.get('.annotation-row').attributes('aria-current')).toBe('true')
    expect(wrapper.get('.annotation-row__copy-link').classes()).toContain('prks-btn--compact')
    expect(wrapper.get('.annotation-row__metadata').text()).toContain('Topic')
    expect(wrapper.get('.annotation-row__edit-comment').text()).toBe('Edit/Add comment')
    expect(wrapper.get('.annotation-row__delete').text()).toBe('Delete')
    expect(wrapper.get('.annotation-row__copy-link').attributes('aria-live')).toBe('polite')
    await wrapper.get('.annotation-row__jump').trigger('keydown', { key: 'Enter' })
    expect(jumps).toHaveLength(0)
    await wrapper.get('.annotation-row').trigger('keydown', { key: 'Enter' })
    expect(jumps.splice(0)).toEqual([{ id: 'ann-a', epoch: 1, viewerToken: 4, generation: 3 }])
    await wrapper.get('.annotation-row__jump').trigger('click')
    expect(jumps).toEqual([{ id: 'ann-a', epoch: 1, viewerToken: 4, generation: 3 }])
  })

  it.each([
    [true, 'Copied', 'Kopiert'],
    [false, 'Copy failed', 'Kopieren fehlgeschlagen'],
  ] as const)('updates the translated Copy link label after a copy result of %s', async (ok, label, translated) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const runtime = installDrawerLocales()
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state,
        tabId: 'tab-a',
        onClose: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onCopy: async () => ok,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    const button = wrapper.get('.annotation-row__copy-link')
    await button.trigger('click')
    await nextTick()
    expect(button.classes().includes('prks-btn--compact')).toBe(ok)
    expect(button.text()).toBe(label)
    runtime.setPreference('de')
    await nextTick()
    expect(button.text()).toBe(translated)
    await vi.advanceTimersByTimeAsync(1200)
    expect(button.text()).toBe('Link kopieren')
    runtime.setPreference('en')
    await nextTick()
    expect(button.text()).toBe('Copy link')
  })

  it('ignores late copies and clears each row’s feedback when the drawer closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let finish!: (ok: boolean) => void
    const pending = new Promise<boolean>((resolve) => { finish = resolve })
    const onCopy = vi.fn(async (id: string) => id === 'ann-a').mockReturnValueOnce(pending)
    const view = { ...state, items: [...state.items, { ...state.items[0]!, id: 'ann-b' }] }
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: view,
        tabId: 'tab-a',
        onClose: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onCopy,
      },
    })
    mounted.push(wrapper)
    const first = wrapper.get('[data-ann-id="ann-a"] .annotation-row__copy-link')
    const second = wrapper.get('[data-ann-id="ann-b"] .annotation-row__copy-link')
    await first.trigger('click')
    await first.trigger('click')
    await second.trigger('click')
    finish(false)
    await nextTick()
    expect(first.text()).toBe('Copied')
    expect(second.text()).toBe('Copy failed')
    await wrapper.setProps({ state: { ...view, open: false } })
    await wrapper.setProps({ state: view })
    expect(wrapper.findAll('.annotation-row__copy-link').map((button) => button.text()))
      .toEqual(['Copy link', 'Copy link'])
  })

  it('finds rendered annotation fields and keeps jumps tied to the original item', async () => {
    const onJump = vi.fn()
    const onClose = vi.fn()
    const items = [
      ...state.items,
      { ...state.items[0], id: 'ann-b', pageLabel: 'Page 9', text: 'Marsh', comment: 'River', metadataLabels: ['Tides', 'Straße'] },
    ]
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: { ...state, items }, tabId: 'tab-a', onJump, onClose,
        onEdit: () => {}, onDelete: () => {}, onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    const find = () => wrapper.get('button[title="Find annotations"]')
    await find().trigger('click')
    await nextTick()
    const field = wrapper.get('input[type="search"]')
    expect(document.activeElement).toBe(field.element)
    expect(field.attributes('id')).toBe('prks-pdf-find-annotations-tab-a')
    for (const term of ['Page 9', '  MARsh ', 'river', 'TIDES', 'strasse']) {
      await field.setValue(term)
      expect(wrapper.get('[role="status"]').text()).toBe('1 of 2 matching')
      expect(wrapper.get('.annotation-row').attributes('data-ann-id')).toBe('ann-b')
    }
    await field.trigger('keydown', { key: 'Enter' })
    expect(document.activeElement).toBe(wrapper.get('.annotation-row__page-jump').element)
    expect(onJump).not.toHaveBeenCalled()
    await wrapper.get('.annotation-row__jump').trigger('click')
    expect(onJump).toHaveBeenCalledWith('ann-b', { generation: 3, epoch: 1, viewerToken: 4 })
    await field.setValue('ann-a')
    expect(wrapper.get('.pdf-annotation-drawer__empty').text()).toBe('No results found')
    await field.trigger('keydown', { key: 'Escape' })
    expect(wrapper.findAll('.annotation-row')).toHaveLength(2)
    await field.trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(document.activeElement).toBe(find().element)
    expect(onClose).not.toHaveBeenCalled()
    await find().trigger('click')
    await nextTick()
    await wrapper.get('input').setValue('Tides')
    await wrapper.setProps({ state: { ...state, items, viewerToken: 5 } })
    await nextTick()
    expect(wrapper.find('input').exists()).toBe(false)
    expect(wrapper.findAll('.annotation-row')).toHaveLength(2)
    expect(document.activeElement).toBe(find().element)
  })

  it('returns focus to Find when a refreshed annotation stops matching', async () => {
    const items = [
      ...state.items,
      { ...state.items[0], id: 'ann-b', pageLabel: 'Page 9', text: 'Marsh', comment: 'Heron count' },
    ]
    const outside = document.createElement('button')
    document.body.append(outside)
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: { ...state, items }, tabId: 'tab-a', onJump: () => {}, onClose: () => {},
        onEdit: () => {}, onDelete: () => {}, onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    try {
      await wrapper.get('button[title="Find annotations"]').trigger('click')
      await nextTick()
      const field = wrapper.get('input[type="search"]')
      await field.setValue('heron')
      await field.trigger('keydown', { key: 'Enter' })
      expect(document.activeElement).toBe(wrapper.get('.annotation-row__page-jump').element)
      const edited = (comment: string) => items.map(item => item.id === 'ann-b' ? { ...item, comment } : item)
      await wrapper.setProps({ state: { ...state, items: edited('Egret count') } })
      await nextTick()
      expect(wrapper.find('.annotation-row').exists()).toBe(false)
      expect(document.activeElement).toBe(field.element)

      await wrapper.setProps({ state: { ...state, items: edited('Heron count') } })
      await field.trigger('keydown', { key: 'Enter' })
      outside.focus()
      await wrapper.setProps({ state: { ...state, items: edited('Egret count') } })
      await nextTick()
      expect(document.activeElement).toBe(outside)
    } finally {
      outside.remove()
    }
  })

  it('moves focus to the panel when a refresh leaves one annotation and removes Find', async () => {
    const items = [
      ...state.items,
      { ...state.items[0], id: 'ann-b', pageLabel: 'Page 9', text: 'Marsh', comment: 'Heron count' },
    ]
    const outside = document.createElement('button')
    document.body.append(outside)
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: { ...state, items }, tabId: 'tab-a', onJump: () => {}, onClose: () => {},
        onEdit: () => {}, onDelete: () => {}, onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    try {
      const find = () => wrapper.find('button[title="Find annotations"]')
      await find().trigger('click')
      await nextTick()
      await wrapper.get('input[type="search"]').trigger('keydown', { key: 'Escape' })
      await nextTick()
      expect(document.activeElement).toBe(find().element)
      await wrapper.setProps({ state: { ...state, items: [items[0]!] } })
      await nextTick()
      expect(find().exists()).toBe(false)
      expect(document.activeElement).toBe(wrapper.element)

      await wrapper.setProps({ state: { ...state, items } })
      outside.focus()
      await wrapper.setProps({ state: { ...state, items: [items[0]!] } })
      await nextTick()
      expect(document.activeElement).toBe(outside)
    } finally {
      outside.remove()
    }
  })

  it('pins and resizes through the open generation', async () => {
    const pins: boolean[] = []
    const widths: Array<{ width: number; persist: boolean; epoch: number }> = []
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: { ...state, pinned: false, pinEnabled: true, placement: 'overlay', width: 352 },
        tabId: 'tab-a',
        onClose: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onCopy: async () => true,
        onPin: (pinned, ticket) => {
          pins.push(pinned)
          expect(ticket).toMatchObject({ epoch: 1, viewerToken: 4, generation: 3 })
        },
        onResize: (width, ticket, options) => {
          widths.push({ width, persist: options.persist, epoch: ticket.epoch })
        },
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    await wrapper.get('button[aria-pressed]').trigger('click')
    expect(pins).toEqual([true])
    const handle = wrapper.get('[role="separator"]')
    await handle.trigger('keydown', { key: 'ArrowLeft' })
    expect(widths).toEqual([{ width: 368, persist: true, epoch: 1 }])
    await wrapper.setProps({
      state: { ...state, placement: 'sheet', pinEnabled: false, pinned: false },
    })
    expect(wrapper.find('[role="separator"]').exists()).toBe(false)
    expect(wrapper.get('[data-prks-role="pdf-annotation-drawer"]').attributes('role')).toBe('dialog')
  })

  it('names the pin button for the placement that is showing', async () => {
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: { ...state, pinned: true, pinEnabled: true, placement: 'overlay', width: 352 },
        tabId: 'tab-a',
        onClose: () => {},
        onPin: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    const pin = () => wrapper.findAll('button').find((button) => button.text() === 'Pin' || button.text() === 'Unpin')
    expect(pin()?.text()).toBe('Pin')
    expect(pin()?.attributes('aria-pressed')).toBe('false')
    await wrapper.setProps({
      state: { ...state, pinned: true, pinEnabled: false, placement: 'sheet', width: 352 },
    })
    expect(pin()?.text()).toBe('Pin')
    expect(pin()?.attributes('aria-pressed')).toBe('false')
    expect(pin()?.attributes('disabled')).toBeDefined()
    await wrapper.setProps({
      state: { ...state, pinned: true, pinEnabled: true, placement: 'pinned', width: 352 },
    })
    expect(pin()?.text()).toBe('Unpin')
    expect(pin()?.attributes('aria-pressed')).toBe('true')
  })

  it('reuses the gesture ticket, coalesces moves, and restores on cancel', async () => {
    const frames: Array<FrameRequestCallback> = []
    const originalFrame = window.requestAnimationFrame
    const originalCancel = window.cancelAnimationFrame
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }
    window.cancelAnimationFrame = (id: number) => {
      frames[id - 1] = () => {}
    }
    try {
      const calls: Array<{
        width: number
        ticket: { generation: number; epoch: number; viewerToken: number }
        persist: boolean
        preview?: boolean
        cancel?: boolean
      }> = []
      const wrapper = mount(WorkPdfAnnotationDrawer, {
        props: {
          state: { ...state, pinned: true, pinEnabled: true, placement: 'pinned', width: 352 },
          tabId: 'tab-a',
          onClose: () => {},
          onJump: () => {},
          onEdit: () => {},
          onDelete: () => {},
          onCopy: async () => true,
          onResize: (width, ticket, options) => {
            calls.push({ width, ticket, persist: options.persist, preview: options.preview, cancel: options.cancel })
          },
        },
        attachTo: document.body,
      })
      mounted.push(wrapper)
      await nextTick()
      const handle = wrapper.get('.pdf-annotation-drawer__resize').element
      handle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 400,
        pointerId: 7,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 380,
        pointerId: 7,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 360,
        pointerId: 7,
        bubbles: true,
        cancelable: true,
      }))
      expect(calls).toEqual([])
      expect(frames).toHaveLength(1)
      frames[0]?.(0)
      expect(calls).toEqual([
        { width: 392, ticket: calls[0]?.ticket, persist: false, preview: true, cancel: undefined },
      ])
      const captured = calls[0]?.ticket
      document.dispatchEvent(new PointerEvent('pointercancel', {
        pointerId: 7,
        bubbles: true,
        cancelable: true,
      }))
      expect(calls).toEqual([
        { width: 392, ticket: captured, persist: false, preview: true, cancel: undefined },
        { width: 352, ticket: captured, persist: false, preview: undefined, cancel: true },
      ])
      expect(calls[1]?.ticket).toBe(captured)
    } finally {
      window.requestAnimationFrame = originalFrame
      window.cancelAnimationFrame = originalCancel
    }
  })

  it('commits the latest coalesced width once on pointerup', async () => {
    const frames: Array<FrameRequestCallback> = []
    const originalFrame = window.requestAnimationFrame
    const originalCancel = window.cancelAnimationFrame
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }
    window.cancelAnimationFrame = () => {}
    try {
      const calls: Array<{ width: number; ticket: object; persist: boolean; preview?: boolean }> = []
      const wrapper = mount(WorkPdfAnnotationDrawer, {
        props: {
          state: { ...state, pinned: true, pinEnabled: true, placement: 'pinned', width: 352 },
          tabId: 'tab-a',
          onClose: () => {},
          onJump: () => {},
          onEdit: () => {},
          onDelete: () => {},
          onCopy: async () => true,
          onResize: (width, ticket, options) => {
            calls.push({ width, ticket, persist: options.persist, preview: options.preview })
          },
        },
        attachTo: document.body,
      })
      mounted.push(wrapper)
      await nextTick()
      const handle = wrapper.get('.pdf-annotation-drawer__resize').element
      handle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 200,
        pointerId: 3,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 184,
        pointerId: 3,
        bubbles: true,
        cancelable: true,
      }))
      frames[0]?.(0)
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 3,
        bubbles: true,
        cancelable: true,
      }))
      expect(calls.map((call) => ({ width: call.width, persist: call.persist, preview: call.preview }))).toEqual([
        { width: 368, persist: false, preview: true },
        { width: 368, persist: true, preview: undefined },
      ])
      expect(calls[1]?.ticket).toBe(calls[0]?.ticket)
    } finally {
      window.requestAnimationFrame = originalFrame
      window.cancelAnimationFrame = originalCancel
    }
  })

  it('resizes from the painted width and leaves a no-move click on the preference', async () => {
    const create = (window as Window & {
      createWorkPdfRuntime?: (options: { workId: string }) => {
        openAnnotationDrawer: () => boolean
        setAnnotationDrawerPinned: (pinned: boolean) => boolean
        setAnnotationDrawerWidth: (width: number, options?: { persist?: boolean }) => boolean
        noteAnnotationDrawerFrame: (frame: { paneWidth: number; mobile: boolean }) => void
        readAnnotationDrawer: () => {
          pinned: boolean
          pinEnabled: boolean
          placement: 'closed' | 'overlay' | 'pinned' | 'sheet'
          width: number
          layoutWidth: number
          minWidth: number
          maxWidth: number
          interactionMax: number
          defaultWidth: number
        }
        annotationDrawerLayoutWidth: (requested: number) => number
        destroy: () => void
      }
    }).createWorkPdfRuntime
    expect(typeof create).toBe('function')
    if (typeof create !== 'function') return
    const makeRuntime = create
    const frames: Array<FrameRequestCallback> = []
    const originalFrame = window.requestAnimationFrame
    const originalCancel = window.cancelAnimationFrame
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }
    window.cancelAnimationFrame = () => {}

    function cappedRuntime() {
      const runtime = makeRuntime({ workId: 'work-a' })
      runtime.openAnnotationDrawer()
      runtime.setAnnotationDrawerPinned(true)
      runtime.setAnnotationDrawerWidth(480, { persist: true })
      runtime.noteAnnotationDrawerFrame({ paneWidth: 700, mobile: false })
      const read = runtime.readAnnotationDrawer()
      expect(read.placement).toBe('pinned')
      expect(read.width).toBe(480)
      expect(read.layoutWidth).toBe(380)
      expect(read.interactionMax).toBe(380)
      const commits: number[] = []
      const previews: number[] = []
      const cancels: Array<{ width: number; ticket: object }> = []
      const wrapper = mount(WorkPdfAnnotationDrawer, {
        props: {
          state: {
            ...state,
            pinned: read.pinned,
            pinEnabled: read.pinEnabled,
            placement: read.placement,
            width: read.width,
            layoutWidth: read.layoutWidth,
            minWidth: read.minWidth,
            maxWidth: read.maxWidth,
            interactionMax: read.interactionMax,
            defaultWidth: read.defaultWidth,
          },
          tabId: 'tab-a',
          onClose: () => {},
          onJump: () => {},
          onEdit: () => {},
          onDelete: () => {},
          onCopy: async () => true,
          onResize: (width, ticket, options) => {
            if (options.cancel) cancels.push({ width, ticket })
            if (options.preview) previews.push(width)
            if (options.persist) {
              commits.push(width)
              runtime.setAnnotationDrawerWidth(width, { persist: true })
            }
          },
        },
        attachTo: document.body,
      })
      mounted.push(wrapper)
      return { runtime, commits, previews, cancels, wrapper }
    }

    try {
      const widened = cappedRuntime()
      await nextTick()
      const wideHandle = widened.wrapper.get('[role="separator"]')
      expect(wideHandle.attributes('aria-valuemax')).toBe('380')
      expect(wideHandle.attributes('aria-valuenow')).toBe('380')
      await wideHandle.trigger('keydown', { key: 'ArrowLeft' })
      expect(widened.commits).toEqual([])
      expect(widened.runtime.readAnnotationDrawer().width).toBe(480)
      const stillHandle = widened.wrapper.get('.pdf-annotation-drawer__resize').element
      stillHandle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 400,
        pointerId: 15,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 15,
        bubbles: true,
        cancelable: true,
      }))
      expect(widened.commits).toEqual([])
      expect(widened.cancels.map((cancel) => cancel.width)).toEqual([380])
      expect(widened.runtime.readAnnotationDrawer().width).toBe(480)
      widened.runtime.noteAnnotationDrawerFrame({ paneWidth: 1100, mobile: false })
      expect(widened.runtime.readAnnotationDrawer().width).toBe(480)
      expect(widened.runtime.readAnnotationDrawer().layoutWidth).toBe(480)
      widened.runtime.destroy()

      const blocked = cappedRuntime()
      await nextTick()
      const blockedHandle = blocked.wrapper.get('.pdf-annotation-drawer__resize').element
      blockedHandle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 400,
        pointerId: 11,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 360,
        pointerId: 11,
        bubbles: true,
        cancelable: true,
      }))
      frames.at(-1)?.(0)
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 11,
        bubbles: true,
        cancelable: true,
      }))
      expect(blocked.commits).toEqual([])
      expect(blocked.previews.every((width) => width <= 380)).toBe(true)
      expect(blocked.runtime.readAnnotationDrawer().width).toBe(480)
      blocked.runtime.destroy()

      const dragged = cappedRuntime()
      await nextTick()
      const dragHandle = dragged.wrapper.get('.pdf-annotation-drawer__resize').element
      dragHandle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 300,
        pointerId: 12,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 316,
        pointerId: 12,
        bubbles: true,
        cancelable: true,
      }))
      expect(dragged.previews).toEqual([])
      frames.at(-1)?.(0)
      expect(dragged.previews).toEqual([364])
      expect(dragged.runtime.annotationDrawerLayoutWidth(364)).toBe(364)
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 12,
        bubbles: true,
        cancelable: true,
      }))
      expect(dragged.commits).toEqual([364])
      expect(dragged.runtime.readAnnotationDrawer().width).toBe(364)
      expect(dragged.runtime.readAnnotationDrawer().layoutWidth).toBe(364)
      dragged.runtime.destroy()

      const keyed = cappedRuntime()
      await nextTick()
      const keyHandle = keyed.wrapper.get('[role="separator"]')
      expect(keyHandle.attributes('aria-valuenow')).toBe('380')
      await keyHandle.trigger('keydown', { key: 'ArrowRight' })
      expect(keyed.commits).toEqual([364])
      expect(keyed.runtime.readAnnotationDrawer().width).toBe(364)
      expect(keyed.runtime.readAnnotationDrawer().layoutWidth).toBe(364)
      expect(keyHandle.attributes('aria-valuenow')).toBe('364')
      keyed.runtime.destroy()

      const returned = cappedRuntime()
      await nextTick()
      const returnHandle = returned.wrapper.get('.pdf-annotation-drawer__resize').element
      returnHandle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 300,
        pointerId: 14,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 316,
        pointerId: 14,
        bubbles: true,
        cancelable: true,
      }))
      frames.at(-1)?.(0)
      expect(returned.previews).toEqual([364])
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 300,
        pointerId: 14,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 14,
        bubbles: true,
        cancelable: true,
      }))
      expect(returned.commits).toEqual([])
      expect(returned.cancels.map((cancel) => cancel.width)).toEqual([380])
      expect(returned.runtime.readAnnotationDrawer().width).toBe(480)
      expect(returned.runtime.readAnnotationDrawer().layoutWidth).toBe(380)
      returned.runtime.destroy()
    } finally {
      window.requestAnimationFrame = originalFrame
      window.cancelAnimationFrame = originalCancel
    }
  })

  it('refreshes separator ARIA when the pane grows without rebinding', async () => {
    const win = window as Window & {
      prksBindDrawerWidthSeparator?: (
        element: HTMLElement,
        cfg: object,
      ) => { release: () => void; refresh: () => void }
      createWorkPdfRuntime?: (options: { workId: string }) => {
        openAnnotationDrawer: () => boolean
        setAnnotationDrawerPinned: (pinned: boolean) => boolean
        setAnnotationDrawerWidth: (width: number, options?: { persist?: boolean }) => boolean
        noteAnnotationDrawerFrame: (frame: { paneWidth: number; mobile: boolean }) => void
        readAnnotationDrawer: () => {
          pinned: boolean
          pinEnabled: boolean
          placement: 'closed' | 'overlay' | 'pinned' | 'sheet'
          width: number
          layoutWidth: number
          minWidth: number
          maxWidth: number
          interactionMax: number
          defaultWidth: number
        }
        destroy: () => void
      }
    }
    const originalBind = win.prksBindDrawerWidthSeparator
    const create = win.createWorkPdfRuntime
    expect(typeof originalBind).toBe('function')
    expect(typeof create).toBe('function')
    if (typeof originalBind !== 'function' || typeof create !== 'function') return
    let binds = 0
    win.prksBindDrawerWidthSeparator = (element, cfg) => {
      binds += 1
      return originalBind(element, cfg)
    }
    const runtime = create({ workId: 'work-a' })
    runtime.openAnnotationDrawer()
    runtime.setAnnotationDrawerPinned(true)
    runtime.setAnnotationDrawerWidth(480, { persist: true })
    runtime.noteAnnotationDrawerFrame({ paneWidth: 700, mobile: false })
    const read = runtime.readAnnotationDrawer()
    expect(read.layoutWidth).toBe(380)
    expect(read.interactionMax).toBe(380)
    const cancels: number[] = []
    try {
      const wrapper = mount(WorkPdfAnnotationDrawer, {
        props: {
          state: {
            ...state,
            pinned: true,
            pinEnabled: true,
            placement: 'pinned',
            width: read.width,
            layoutWidth: read.layoutWidth,
            minWidth: read.minWidth,
            maxWidth: read.maxWidth,
            interactionMax: read.interactionMax,
            defaultWidth: read.defaultWidth,
          },
          tabId: 'tab-a',
          onClose: () => {},
          onJump: () => {},
          onEdit: () => {},
          onDelete: () => {},
          onCopy: async () => true,
          onResize: (_width, _ticket, options) => {
            if (options.cancel) cancels.push(1)
          },
        },
        attachTo: document.body,
      })
      mounted.push(wrapper)
      await nextTick()
      const handle = wrapper.get('.pdf-annotation-drawer__resize').element
      expect(binds).toBe(1)
      expect(handle.getAttribute('aria-valuenow')).toBe('380')
      expect(handle.getAttribute('aria-valuemax')).toBe('380')
      runtime.noteAnnotationDrawerFrame({ paneWidth: 1100, mobile: false })
      const grew = runtime.readAnnotationDrawer()
      expect(grew.layoutWidth).toBe(480)
      expect(grew.interactionMax).toBe(480)
      await wrapper.setProps({
        state: {
          ...state,
          pinned: true,
          pinEnabled: true,
          placement: 'pinned',
          width: grew.width,
          layoutWidth: grew.layoutWidth,
          minWidth: grew.minWidth,
          maxWidth: grew.maxWidth,
          interactionMax: grew.interactionMax,
          defaultWidth: grew.defaultWidth,
        },
      })
      await nextTick()
      expect(wrapper.get('.pdf-annotation-drawer__resize').element).toBe(handle)
      expect(binds).toBe(1)
      expect(handle.getAttribute('aria-valuenow')).toBe('480')
      expect(handle.getAttribute('aria-valuemax')).toBe('480')
      handle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 240,
        pointerId: 31,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      expect(handle.classList.contains('is-dragging')).toBe(true)
      await wrapper.setProps({
        state: {
          ...state,
          pinned: true,
          pinEnabled: true,
          placement: 'pinned',
          width: grew.width,
          layoutWidth: grew.layoutWidth,
          minWidth: 256,
          maxWidth: grew.maxWidth,
          interactionMax: grew.interactionMax,
          defaultWidth: grew.defaultWidth,
        },
      })
      await nextTick()
      expect(binds).toBe(1)
      expect(handle.classList.contains('is-dragging')).toBe(true)
      expect(cancels).toEqual([])
      expect(handle.getAttribute('aria-valuemin')).toBe('256')
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 31,
        bubbles: true,
        cancelable: true,
      }))
    } finally {
      runtime.destroy()
      win.prksBindDrawerWidthSeparator = originalBind
    }
  })

  it('clamps separator values before commit and ARIA', async () => {
    const frames: Array<FrameRequestCallback> = []
    const originalFrame = window.requestAnimationFrame
    const originalCancel = window.cancelAnimationFrame
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }
    window.cancelAnimationFrame = () => {}
    try {
      const widths: Array<{ width: number; preview?: boolean; persist?: boolean; cancel?: boolean }> = []
      const wrapper = mount(WorkPdfAnnotationDrawer, {
        props: {
          state: {
            ...state,
            pinned: true,
            pinEnabled: true,
            placement: 'pinned',
            width: 480,
            layoutWidth: 480,
            minWidth: 240,
            maxWidth: 480,
          },
          tabId: 'tab-a',
          onClose: () => {},
          onJump: () => {},
          onEdit: () => {},
          onDelete: () => {},
          onCopy: async () => true,
          onResize: (width, _ticket, options) => {
            widths.push({
              width,
              preview: options.preview,
              persist: options.persist,
              cancel: options.cancel,
            })
          },
        },
        attachTo: document.body,
      })
      mounted.push(wrapper)
      await nextTick()
      const handle = wrapper.get('[role="separator"]')
      await handle.trigger('keydown', { key: 'ArrowLeft' })
      expect(widths).toEqual([])
      expect(handle.attributes('aria-valuenow')).toBe('480')
      handle.element.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 200,
        pointerId: 21,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 150,
        pointerId: 21,
        bubbles: true,
        cancelable: true,
      }))
      frames.at(-1)?.(0)
      expect(widths).toEqual([
        { width: 480, preview: true, persist: false, cancel: undefined },
      ])
      expect(handle.attributes('aria-valuenow')).toBe('480')
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 21,
        bubbles: true,
        cancelable: true,
      }))
      expect(widths).toEqual([
        { width: 480, preview: true, persist: false, cancel: undefined },
        { width: 480, preview: undefined, persist: false, cancel: true },
      ])

      await wrapper.setProps({
        state: {
          ...state,
          pinned: true,
          pinEnabled: true,
          placement: 'pinned',
          width: 250,
          layoutWidth: 250,
          minWidth: 240,
          maxWidth: 480,
        },
      })
      await nextTick()
      const narrow = wrapper.get('[role="separator"]')
      narrow.element.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: 100,
        pointerId: 22,
        button: 0,
        bubbles: true,
        cancelable: true,
      }))
      document.dispatchEvent(new PointerEvent('pointermove', {
        clientX: 140,
        pointerId: 22,
        bubbles: true,
        cancelable: true,
      }))
      frames.at(-1)?.(0)
      expect(widths.at(-1)).toEqual({ width: 240, preview: true, persist: false, cancel: undefined })
      expect(narrow.attributes('aria-valuenow')).toBe('240')
      document.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 22,
        bubbles: true,
        cancelable: true,
      }))
      expect(widths.at(-1)).toEqual({ width: 240, preview: undefined, persist: true, cancel: undefined })
      expect(narrow.attributes('aria-valuenow')).toBe('240')
    } finally {
      window.requestAnimationFrame = originalFrame
      window.cancelAnimationFrame = originalCancel
    }
  })

  it('closes a keyboard-opened drawer on Escape and restores the opener', async () => {
    const opener = document.createElement('button')
    opener.type = 'button'
    opener.textContent = 'Annotations'
    document.body.appendChild(opener)
    opener.focus()
    const closes: number[] = []
    const view = { ...state, open: false }
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state: view,
        tabId: 'tab-a',
        onClose: () => {
          closes.push(view.epoch)
        },
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    await wrapper.setProps({ state: { ...view, open: true } })
    await nextTick()
    expect(wrapper.findAll('button').some((button) => button.text() === 'Close')).toBe(false)
    expect(document.activeElement).toBe(wrapper.element)
    wrapper.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closes).toEqual([1])
    await wrapper.setProps({ state: { ...view, open: false } })
    await nextTick()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('keeps the clicked Delete button busy until the delete settles', async () => {
    let finish: (ok: boolean) => void = () => {}
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve
    })
    let capturedWhileFocused = false
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state,
        tabId: 'tab-a',
        onClose: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => {
          capturedWhileFocused = document.activeElement === deleteButton
          expect(deleteButton.disabled).toBe(false)
          return pending
        },
        onCopy: async () => true,
      },
      attachTo: document.body,
    })
    mounted.push(wrapper)
    const button = wrapper.get('.annotation-row__delete')
    const deleteButton = button.element as HTMLButtonElement
    deleteButton.focus()
    const click = button.trigger('click')
    await flushPromises()
    expect(capturedWhileFocused).toBe(true)
    expect(deleteButton.disabled).toBe(true)
    expect(button.attributes('aria-busy')).toBe('true')
    expect(button.text()).toBe('Deleting…')
    finish(true)
    await click
    await flushPromises()
    expect(deleteButton.disabled).toBe(false)
    expect(button.attributes('aria-busy')).toBeUndefined()
    expect(button.text()).toBe('Delete')
  })
})

describe('annotation delete confirm focus', () => {
  const hosts: Array<{ unmount: () => void }> = []
  const originalFocus = HTMLButtonElement.prototype.focus

  function confirmDelete(): Promise<boolean> {
    const api = window.prksModalHost
    if (!api) return Promise.resolve(false)
    return api.confirm({
      title: 'Delete annotation?',
      message: 'This annotation and any comment on it will be permanently deleted.',
      confirmLabel: 'Delete',
      danger: true,
    })
  }

  afterEach(() => {
    for (const host of hosts.splice(0)) host.unmount()
    HTMLButtonElement.prototype.focus = originalFocus
    document.body.innerHTML = ''
    delete window.prksModalHost
    delete (window as Window & { prksWorkspaceSnapshot?: unknown }).prksWorkspaceSnapshot
  })

  function installConfirm() {
    hosts.push(mount(ModalHost, { attachTo: document.body }))
    HTMLButtonElement.prototype.focus = function focus(this: HTMLButtonElement) {
      if (this.disabled) return
      originalFocus.call(this)
    }
  }

  it('keeps the annotation and restores Delete focus after cancel', async () => {
    const runtime = installDrawerLocales()
    installConfirm()
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state,
        tabId: 'tab-a',
        onClose: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => confirmDelete(),
        onCopy: async () => true,
      },
      attachTo: document.body,
    })
    const button = wrapper.get('.annotation-row__delete')
    const deleteButton = button.element as HTMLButtonElement
    deleteButton.focus()
    deleteButton.click()
    await flushPromises()
    // ModalHost deliberately focuses the topmost confirm on the next frame.
    // A synthetic click before that handoff is not an actionable user click,
    // and leaves its queued focus callback free to steal focus after Cancel.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
    expect(document.activeElement).toBe(document.getElementById('prks-modal-confirm-cancel'))
    const dialog = document.getElementById('prks-modal-confirm')
    expect(dialog?.classList.contains('hidden')).toBe(false)
    expect(deleteButton.disabled).toBe(true)
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await flushPromises()
    expect(dialog?.classList.contains('hidden')).toBe(true)
    expect(wrapper.find('.annotation-row').exists()).toBe(true)
    expect(deleteButton.disabled).toBe(false)
    expect(deleteButton.getAttribute('aria-busy')).toBeNull()
    expect(document.activeElement).toBe(deleteButton)
    runtime.setPreference('de')
    await nextTick()
    expect(deleteButton.title).toBe('Löschen')
    expect(button.get('.prks-btn__label').text()).toBe('Löschen')
    expect(document.activeElement).toBe(deleteButton)
    wrapper.unmount()
  })

  it('restores the owner drawer replacement when cancel follows a repaint', async () => {
    installConfirm()
    const wrapper = mount(WorkPdfAnnotationDrawer, {
      props: {
        state,
        tabId: 'tab-a',
        onClose: () => {},
        onJump: () => {},
        onEdit: () => {},
        onDelete: () => confirmDelete(),
        onCopy: async () => true,
      },
      attachTo: document.body,
    })
    const button = wrapper.get('.annotation-row__delete')
    const deleteButton = button.element as HTMLButtonElement
    deleteButton.focus()
    deleteButton.click()
    await flushPromises()
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
    const cancel = document.getElementById('prks-modal-confirm-cancel')
    expect(document.activeElement).toBe(cancel)
    const other = document.createElement('aside')
    other.setAttribute('data-prks-role', 'pdf-annotation-drawer')
    other.setAttribute('data-prks-owner-tab-id', 'other')
    const otherDelete = document.createElement('button')
    otherDelete.type = 'button'
    otherDelete.className = 'annotation-row__delete'
    other.appendChild(otherDelete)
    document.body.prepend(other)
    const drawer = wrapper.get('[data-prks-role="pdf-annotation-drawer"]').element
    deleteButton.remove()
    const fresh = document.createElement('button')
    fresh.type = 'button'
    fresh.className = 'annotation-row__delete'
    drawer.appendChild(fresh)
    cancel?.click()
    await flushPromises()
    expect(wrapper.find('.annotation-row').exists()).toBe(true)
    expect(document.activeElement).toBe(fresh)
    expect(document.activeElement).not.toBe(otherDelete)
    wrapper.unmount()
  })
})

describe('highlight meanings in the annotation list', () => {
  const row = (id: string, highlight: { color: string, meaning: string } | null, comment = '') =>
    ({ ...state.items[0]!, id, text: id, comment, metadataLabels: [], highlight })
  const list = (...items: ReturnType<typeof row>[]) => mount(WorkPdfAnnotationDrawer, {
    props: {
      state: { ...state, selectedId: '', items }, tabId: 'tab-a',
      onClose: () => {}, onJump: () => {}, onEdit: () => {}, onDelete: () => {}, onCopy: async () => true,
    },
  })
  const claim = { color: '#ffcd45', meaning: 'claim' }
  const evidence = { color: '#86efac', meaning: 'evidence' }
  const shown = (drawer: ReturnType<typeof list>) => drawer.findAll('.annotation-row').map((found) => found.attributes('data-prks-annotation-id') ?? found.text())

  it('filters by meaning, and by none', async () => {
    const drawer = list(row('a', claim), row('b', evidence), row('c', { color: '#ffff00', meaning: '' }), row('d', null), row('e', evidence))
    const filter = drawer.get('[role=group][aria-label="Show highlights by meaning"]')
    expect(filter.findAll('button').map((found) => found.attributes('aria-label'))).toEqual(['Claim, 1', 'Evidence, 2', 'No meaning, 1'])
    expect(filter.findAll('button').map((found) => found.text())).toEqual(['Claim1', 'Evidence2', 'No meaning1'])
    const [, second, none] = filter.findAll('button')
    await second!.trigger('click')
    expect(shown(drawer)).toHaveLength(2)
    expect(drawer.findAll('.annotation-row__meaning').map((found) => found.text())).toEqual(['Evidence', 'Evidence'])
    await none!.trigger('click')
    expect(shown(drawer)).toHaveLength(1)
    await none!.trigger('click')
    expect(shown(drawer)).toHaveLength(5)
    drawer.unmount()
  })

  it('shows all again when the last highlight of the chosen meaning is gone', async () => {
    const items = [row('a', claim), row('b', evidence), row('c', { color: '#ffff00', meaning: '' })]
    const drawer = list(...items)
    await drawer.get('[aria-label="Evidence, 1"]').trigger('click')
    await drawer.setProps({ state: { ...state, selectedId: '', items: [items[0]!, items[2]!] } })
    expect(shown(drawer)).toHaveLength(2)
    drawer.unmount()
  })

  it('has no filter where all highlights mean the same', () => {
    const drawer = list(row('a', claim), row('b', claim), row('c', null))
    expect(drawer.find('[role=group]').exists()).toBe(false)
    drawer.unmount()
  })
})
