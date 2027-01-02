import '../../../frontend/js/shortcut-letter.js'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { h, render } from 'vue'
import PrksWorkCard from './PrksWorkCard.vue'
import { workMenu } from './work-menu'
import { workPreview } from './work-preview'
import {
  WORK_THUMB_PLACEHOLDER,
  workCardCollectionFingerprint,
  workCardCreditText,
  workCardEmptyThumbTitle,
  workCardFormatLabel,
  workCardSourceKind,
  workCardThumbOptions,
  workCardThumbUrl,
  workCardYearPlain,
} from './work-card'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Work-card helpers', () => {
  it('does not take an entry with a link for a video', () => {
    expect(workCardSourceKind({ id: 'W-1', source_url: 'https://example.org/essay' })).toBe('')
    expect(workCardSourceKind({ id: 'W-1', source_kind: 'video', source_url: 'https://youtu.be/dQw4w9WgXcQ' })).toBe('video')
  })

  it('keeps bibliographic credit and year separate from contextual subtitle', () => {
    const work = {
      id: 'W-1',
      title: 'The Culture Industry',
      primary_author: 'Theodor W. Adorno',
      year: '1972',
    }
    expect(workCardCreditText(work)).toBe('Author: Theodor W. Adorno')
    expect(workCardCreditText({ author_text: 'A & B <C>' })).toBe('Author: A & B <C>')
    // A linked Author, then the typed author, then a linked Editor.
    const credits = { linked_authors: 'Linked', author_text: 'Typed', primary_editor: 'Editor' }
    expect(workCardCreditText(credits)).toBe('Author: Linked')
    expect(workCardCreditText({ ...credits, doc_type: 'interview' })).toBe('Linked')
    expect(workCardCreditText({ author_text: 'Marić, Luka', doc_type: 'interview' })).toBe('Marić, Luka')
    expect(workCardCreditText({ ...credits, linked_authors: '' })).toBe('Author: Typed')
    expect(workCardCreditText({ ...credits, linked_authors: '', author_text: '' })).toBe('Editor: Editor')
    expect(workCardYearPlain(work)).toBe('1972')
    expect(workCardYearPlain({ id: 'W-2', published_date: '2001-06-01' })).toBe('2001')
    expect(workCardYearPlain({ id: 'W-bad', year: [] })).toBe('')
  })

  it('suppresses cached thumbs and states PDF page 1 explicitly', () => {
    const pdf = { id: 'W-8', file_path: '/api/assets/AS-w8-pdf/content' }
    expect(workCardThumbUrl(pdf)).toBe('/api/works/W-8/thumbnail?page=1')
    expect(workCardThumbUrl(pdf, { suppressThumbnail: true })).toBe('')
    expect(workCardEmptyThumbTitle(pdf, { suppressThumbnail: true })).toBe('Preview not available offline')
    expect(workCardThumbOptions(true, { subtitle: 'sub' })).toEqual({
      subtitle: 'sub',
      suppressThumbnail: true,
    })
    expect(workCardThumbOptions(false, { subtitle: 'sub' })).toEqual({ subtitle: 'sub' })
  })

  it('fingerprints work/thumb identity, not parent noise', () => {
    const pdf = { id: 'W-8', file_path: '/api/assets/AS-w8-pdf/content', thumb_page: 1, title: 'One' }
    const sameThumb = workCardCollectionFingerprint([{ ...pdf, title: 'Edited' }])
    const origin = workCardCollectionFingerprint([pdf])
    expect(sameThumb).toBe(origin)
    expect(workCardCollectionFingerprint([{ ...pdf, thumb_page: 2 }])).not.toBe(origin)
    expect(
      workCardCollectionFingerprint([
        { id: 'W-5', source_kind: 'video', thumb_url: 'https://img.example/a.jpg' },
      ]),
    ).not.toBe(
      workCardCollectionFingerprint([
        { id: 'W-5', sourceKind: 'video', thumbUrl: 'https://img.example/b.jpg' },
      ]),
    )
    expect(workCardCollectionFingerprint([pdf], { suppressThumbnail: true })).not.toBe(origin)
  })
})

describe('PrksWorkCard', () => {
  it('is one dense navigation card with meta above context', () => {
    const wrapper = mount(PrksWorkCard, {
      props: {
        work: {
          id: 'W-1',
          title: 'The Culture Industry',
          primary_author: 'Theodor W. Adorno',
          year: '1972',
          status: 'In Progress',
          file_size_bytes: 1024 * 1024,
          file_path: '/api/assets/AS-w1-pdf/content',
        },
        options: { subtitle: 'Added Sep 5, 2026' },
      },
    })
    const card = wrapper.get('.project-card--work-card')
    expect(card.attributes('data-work-id')).toBe('W-1')
    expect(card.attributes('data-prks-route')).toBe('#/works/W-1')
    expect(card.attributes('role')).toBeUndefined()
    expect(card.attributes('tabindex')).toBeUndefined()
    const link = wrapper.get('a.work-card__link')
    expect(link.element.tagName).toBe('A')
    expect(link.attributes('href')).toBe('#/works/W-1')
    expect(link.attributes('aria-label')).toBe('The Culture Industry')
    expect(wrapper.find('.work-card__select').exists()).toBe(false)
    expect(wrapper.get('.card-title').text()).toBe('The Culture Industry')
    expect(wrapper.get('.work-card__meta').text()).toBe('Author: Theodor W. Adorno · 1972')
    expect(wrapper.get('.work-card__context').text()).toBe('Added Sep 5, 2026')
    expect(wrapper.get('.work-card__meta').text()).not.toContain('Added Sep 5')
    expect(wrapper.get('.status-badge').text()).toBe('In Progress')
    expect(wrapper.get('.status-badge').attributes('data-status')).toBe('In Progress')
    expect(wrapper.get('.work-card__format').text()).toBe('PDF, 1 MB')
    expect(wrapper.get('.work-card__thumb').classes()).toContain('work-card__thumb--pdf')
    expect(wrapper.get('.work-card__thumb').classes()).toContain('work-card__thumb--loading')
    expect(wrapper.get('.work-card__thumb').attributes('data-prks-thumb-preview-kind')).toBe('pdf')
    expect(wrapper.get('.work-card__thumb').attributes('data-prks-thumb-page')).toBe('1')
    expect(wrapper.get('img').attributes('data-prks-thumb-lazy')).toBe('1')
    expect(wrapper.get('img').attributes('alt')).toBe('')
    expect(wrapper.html()).not.toContain('data-prks-thumb-preview-src')
    expect(wrapper.html()).not.toContain('data-prks-thumb-src=')
  })

  it('names the format with the size, length or number of the file', () => {
    for (const [work, label] of [
      [{ source_kind: 'pdf', file_size_bytes: 4.2 * 1024 * 1024 }, 'PDF, 4.2 MB'],
      [{ file_path: '/api/assets/A-1/content' }, 'PDF'],
      [{ source_kind: 'video' }, 'Video'],
      [{ source_kind: 'video_file', duration_ms: 48.2 * 60_000, file_size_bytes: 9 }, 'Video, 48 min'],
      [{ source_kind: 'video_file', file_size_bytes: 2048 }, 'Video, 2 KB'],
      [{ source_kind: 'audio', duration_ms: 72 * 60_000 }, 'Sound, 1 h 12 min'],
      [{ source_kind: 'audio', duration_ms: 119.8 * 60_000 }, 'Sound, 2 h'],
      [{ source_kind: 'audio', duration_ms: 12_400 }, 'Sound, 12 s'],
      [{ source_kind: 'pictures', picture_count: 12, file_size_bytes: 5, copy_kind: 'paper' }, 'Pictures, 12'],
      [{ source_kind: 'ebook', file_size_bytes: 1024 }, 'E-book, 1 KB'],
      [{ source_kind: 'text', file_size_bytes: 1024 }, 'Text, 1 KB'],
      [{ copy_kind: 'paper' }, 'On paper'],
      [{ source_url: 'https://example.org/a.pdf' }, 'No file'],
    ] as const) expect(workCardFormatLabel(work)).toBe(label)
  })

  it('says how many more files a source has', () => {
    const show = (count: number) => mount(PrksWorkCard, { props: { work: { id: 'W-1', title: 'Harbour books', more_file_count: count } } })
    expect(show(0).find('.work-card__more-files').exists()).toBe(false)
    expect(show(1).get('.work-card__more-files .prks-sr-only').text()).toBe('1 more file')
    expect(show(12).get('.work-card__more-files').attributes('title')).toBe('12 more files')
  })

  it('omits context, hides the type badge, and uses an empty offline thumb', () => {
    const wrapper = mount(PrksWorkCard, {
      props: {
        work: { id: 'W-2', title: 'No Subtitle', year: '2001', doc_type: 'article', file_path: '/api/assets/A-1' },
        options: { hideDocTypeBadge: true, suppressThumbnail: true },
      },
    })
    expect(wrapper.find('.work-card__context').exists()).toBe(false)
    expect(wrapper.get('.work-card__thumb').classes()).toContain('work-card__thumb--empty')
    expect(wrapper.get('.work-card__thumb').attributes('title')).toBe('Preview not available offline')
    expect(wrapper.html()).not.toContain('/thumbnail')
  })

  it('names an entry without a file, online and offline', () => {
    for (const suppressThumbnail of [false, true]) {
      const wrapper = mount(PrksWorkCard, {
        props: { work: { id: 'W-3', title: 'Citation' }, options: { suppressThumbnail } },
      })
      const cover = wrapper.get('.work-card__thumb').attributes()
      expect(cover.title).toBe('No file')
      expect(wrapper.get('.work-card__format').text()).toBe('No file')
    }
  })

  it('keeps video thumbs off the markup URL and empty video slots source-aware', () => {
    const withThumb = mount(PrksWorkCard, {
      props: {
        work: {
          id: 'W-5',
          title: 'Video Work',
          source_kind: 'video',
          thumb_url: 'https://img.example/thumb.jpg',
        },
      },
    })
    expect(withThumb.get('.work-card__thumb').classes()).toContain('work-card__thumb--video')
    expect(withThumb.html()).not.toContain('https://img.example/thumb.jpg')
    expect(withThumb.get('img').attributes('data-prks-thumb-lazy')).toBe('1')

    const empty = mount(PrksWorkCard, {
      props: { work: { id: 'W-6', title: 'Video no thumb', source_kind: 'video' } },
    })
    expect(empty.get('.work-card__thumb').classes()).toContain('work-card__thumb--empty')
    expect(empty.get('.work-card__thumb').classes()).toContain('work-card__thumb--video')
    expect(empty.get('.work-card__thumb').attributes('title')).toBe('No video preview')
  })

  it('recreates the thumb subtree when the same Work changes page', async () => {
    const wrapper = mount(PrksWorkCard, {
      props: {
        work: {
          id: 'W-8',
          title: 'Paged',
          file_path: '/api/assets/AS-w8-pdf/content',
          thumb_page: 1,
        },
      },
    })
    const img = wrapper.get('img').element as HTMLImageElement
    expect(img.getAttribute('data-prks-thumb-lazy')).toBe('1')
    img.setAttribute('src', '/hydrated-page-1.png')
    img.removeAttribute('data-prks-thumb-lazy')
    await wrapper.setProps({
      work: {
        id: 'W-8',
        title: 'Paged',
        file_path: '/api/assets/AS-w8-pdf/content',
        thumb_page: 2,
      },
    })
    const next = wrapper.get('img').element as HTMLImageElement
    expect(next).not.toBe(img)
    expect(next.getAttribute('data-prks-thumb-lazy')).toBe('1')
    expect(next.getAttribute('src')).toBe(WORK_THUMB_PLACEHOLDER)
    expect(wrapper.get('.work-card__thumb').attributes('data-prks-thumb-page')).toBe('2')
  })

  it('states effective PDF page identity for pending page and pending clear', () => {
    const register = vi.fn()
    vi.stubGlobal('prksRegisterWorkThumbUrl', register)

    const stored = mount(PrksWorkCard, {
      props: {
        work: { id: 'W-P', title: 'Paper', file_path: '/api/assets/AS-x-pdf/content', thumb_page: 5 },
      },
    })
    expect(stored.get('.work-card__thumb').attributes('data-prks-thumb-page')).toBe('5')
    expect(register).toHaveBeenCalledWith('W-P', '/api/works/W-P/thumbnail?page=5')

    const pendingPage = mount(PrksWorkCard, {
      props: {
        // Already-effective row after pending SET thumb_page=3.
        work: { id: 'W-P', title: 'Paper', file_path: '/api/assets/AS-x-pdf/content', thumb_page: 3 },
      },
    })
    expect(pendingPage.get('.work-card__thumb').attributes('data-prks-thumb-page')).toBe('3')
    expect(register).toHaveBeenCalledWith('W-P', '/api/works/W-P/thumbnail?page=3')

    const pendingClear = mount(PrksWorkCard, {
      props: {
        // Already-effective row after pending CLEAR while server still has 5.
        work: { id: 'W-P', title: 'Paper', file_path: '/api/assets/AS-x-pdf/content', thumb_page: null },
      },
    })
    expect(pendingClear.get('.work-card__thumb').attributes('data-prks-thumb-page')).toBe('1')
    expect(register).toHaveBeenCalledWith('W-P', '/api/works/W-P/thumbnail?page=1')
    expect(pendingClear.html()).not.toContain('page=5')
  })

  it('keeps offline suppression absolute even when an effective page exists', () => {
    const register = vi.fn()
    vi.stubGlobal('prksRegisterWorkThumbUrl', register)
    const wrapper = mount(PrksWorkCard, {
      props: {
        work: { id: 'W-P', title: 'Paper', file_path: '/api/assets/AS-x-pdf/content', thumb_page: 4 },
        options: { suppressThumbnail: true },
      },
    })
    expect(wrapper.get('.work-card__thumb').classes()).toContain('work-card__thumb--empty')
    expect(wrapper.get('.work-card__thumb').attributes('title')).toBe('Preview not available offline')
    expect(wrapper.html()).not.toContain('/thumbnail')
    expect(wrapper.html()).not.toContain('page=4')
    expect(wrapper.html()).not.toContain('data-prks-thumb-page')
    expect(register).not.toHaveBeenCalled()
  })

  it('exposes selection anchors without injecting a checkbox', () => {
    const wrapper = mount(PrksWorkCard, {
      props: {
        work: { id: 'W-1', title: 'Alpha', file_path: '/api/assets/AS-a-pdf/content' },
      },
    })
    const html = wrapper.html()
    expect(wrapper.get('.project-card--work-card').attributes('data-work-id')).toBe('W-1')
    expect(wrapper.get('.project-card--work-card').attributes('data-prks-route')).toBe('#/works/W-1')
    expect(wrapper.get('a.work-card__link').attributes('href')).toBe('#/works/W-1')
    expect(wrapper.get('a.work-card__link').attributes('aria-label')).toBe('Alpha')
    expect(html).not.toContain('role="link"')
    expect(html).not.toContain('type="checkbox"')
    expect(wrapper.find('.work-card__select').exists()).toBe(false)
    expect(wrapper.find('.work-card__checkbox').exists()).toBe(false)
  })
})

describe('PrksWorkCard preview', () => {
  const work = { id: 'W-P', title: 'Paper', file_path: '/api/assets/AS-x-pdf/content', thumb_page: 4 }

  function stubPreview(selecting = false) {
    const openModal = vi.fn()
    vi.stubGlobal('openModal', openModal)
    vi.stubGlobal('prksSafeWorkThumbSrc', (src: string) => src)
    vi.stubGlobal('prksWorkSelectionIsActive', () => selecting)
    return openModal
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    workPreview.value = null
  })

  it('opens the page of the thumbnail from the button and from P', async () => {
    const openModal = stubPreview()
    const wrapper = mount(PrksWorkCard, { props: { work } })
    const button = wrapper.get<HTMLElement>('.work-card__preview-btn')
    expect(button.attributes('aria-label')).toBe('Preview Paper')
    await button.trigger('click')
    expect(openModal).toHaveBeenLastCalledWith('work-preview-modal', { returnFocus: button.element })
    expect(workPreview.value).toMatchObject({
      title: 'Paper', href: '#/works/W-P', src: '/api/works/W-P/thumbnail?page=4', page: '4',
    })
    const link = wrapper.get<HTMLElement>('.work-card__link')
    expect(link.attributes('aria-keyshortcuts')).toBe('P Shift+F10')
    await link.trigger('keydown', { key: 'p', ctrlKey: true })
    expect(openModal).toHaveBeenCalledTimes(1)
    await link.trigger('keydown', { key: 'п', code: 'KeyP' })
    expect(openModal).toHaveBeenLastCalledWith('work-preview-modal', { returnFocus: link.element })
  })

  it('names the link by its title and describes it with the facts on the card, each once', async () => {
    vi.stubGlobal('prksDocTypeMeta', (type: string) => ({ value: type, label: type }))
    const wrapper = mount(PrksWorkCard, {
      attachTo: document.body,
      props: {
        work: { ...work, status: 'Planned', doc_type: 'article', year: '1986', author_text: 'Frank Jackson' },
        options: { subtitle: 'Position on page 3' },
      },
    })
    const link = wrapper.get('.work-card__link')
    const described = () => (link.attributes('aria-describedby') ?? '').split(' ')
      .map((id) => document.getElementById(id)?.textContent?.trim())
    expect(link.attributes('aria-label')).toBe('Paper')
    expect(described()).toEqual(['Author: Frank Jackson · 1986', 'Planned', 'article', 'PDF', 'Position on page 3'])
    await wrapper.setProps({ work: { id: 'W-P', title: 'Paper' }, options: { hideDocTypeBadge: true } })
    expect(described()).toEqual(['No file'])
    wrapper.unmount()
  })

  it('describes a card by its own facts when two tabs show cards', () => {
    const hosts = ['First', 'Second'].map((author) => {
      const host = document.body.appendChild(document.createElement('div'))
      render(h(PrksWorkCard, { work: { ...work, author_text: author } }), host)
      return host
    })
    for (const host of hosts) {
      const ids = host.querySelector('.work-card__link')?.getAttribute('aria-describedby')?.split(' ') ?? []
      expect(ids.length).toBeGreaterThan(0)
      expect(ids.every((id) => host.contains(document.getElementById(id)))).toBe(true)
    }
    for (const host of hosts) { render(null, host); host.remove() }
  })

  it('opens nothing under the pointer, in Select mode, or for a failed thumbnail', async () => {
    const openModal = stubPreview(true)
    const wrapper = mount(PrksWorkCard, { props: { work } })
    await wrapper.get('.work-card__thumb').trigger('pointerover')
    await wrapper.get('.work-card__link').trigger('keydown', { key: 'p' })
    vi.stubGlobal('prksWorkSelectionIsActive', () => false)
    wrapper.get('.work-card__thumb').element.classList.add('work-card__thumb--error')
    await wrapper.get('.work-card__link').trigger('keydown', { key: 'p' })
    expect(openModal).not.toHaveBeenCalled()
  })

  it('opens nothing for a thumbnail URL that may not load', async () => {
    const openModal = stubPreview()
    vi.stubGlobal('prksSafeWorkThumbSrc', () => '')
    const wrapper = mount(PrksWorkCard, { props: { work } })
    await wrapper.get('.work-card__preview-btn').trigger('click')
    await wrapper.get('.work-card__link').trigger('keydown', { key: 'p' })
    expect(openModal).not.toHaveBeenCalled()
    expect(workPreview.value).toBeNull()
  })

  it('has no preview without a thumbnail', () => {
    const wrapper = mount(PrksWorkCard, { props: { work: { id: 'W-1', title: 'Alpha' } } })
    expect(wrapper.find('.work-card__preview-btn').exists()).toBe(false)
    expect(wrapper.get('.work-card__link').attributes('aria-keyshortcuts')).toBe('Shift+F10')
  })
})

describe('PrksWorkCard menu', () => {
  const work = { id: 'W-M', title: 'Harbours', doc_type: 'book' }

  afterEach(() => {
    workMenu.value = null
    vi.useRealTimers()
    window.getSelection()?.removeAllRanges()
  })

  function card() {
    return mount(PrksWorkCard, { props: { work }, attachTo: document.body })
  }

  it('opens at the pointer, and leaves Shift, marked text and Select mode to the browser', async () => {
    const wrapper = card()
    const title = wrapper.get('.card-title')
    const click = (init: MouseEventInit = {}) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60, ...init })
      title.element.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(click({ shiftKey: true })).toBe(false)
    window.getSelection()!.selectAllChildren(title.element)
    expect(click()).toBe(false)
    window.getSelection()!.removeAllRanges()
    vi.stubGlobal('prksWorkSelectionIsActive', () => true)
    expect(click()).toBe(false)
    expect(workMenu.value).toBeNull()
    vi.stubGlobal('prksWorkSelectionIsActive', () => false)
    expect(click()).toBe(true)
    expect(workMenu.value).toMatchObject({ id: 'W-M', title: 'Harbours', href: '#/works/W-M' })
    expect(workMenu.value!.at.getBoundingClientRect()).toMatchObject({ x: 40, y: 60, width: 0 })
    wrapper.unmount()
  })

  it('opens when a finger stays, not when it moves or is lifted', async () => {
    vi.useFakeTimers()
    const wrapper = card()
    const send = (target: EventTarget, type: string, at = 10) => target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: at, clientY: 10 }))
    const link = wrapper.get('.work-card__link').element
    for (const end of [() => send(window, 'pointerup'), () => send(window, 'pointermove', 40)]) {
      send(link, 'pointerdown')
      end()
      vi.advanceTimersByTime(1000)
      expect(workMenu.value).toBeNull()
    }
    send(link, 'pointerdown')
    send(window, 'pointermove', 14)
    vi.advanceTimersByTime(600)
    expect(workMenu.value?.id).toBe('W-M')
    const released = new Event('touchend', { bubbles: true, cancelable: true })
    link.dispatchEvent(released)
    expect(released.defaultPrevented).toBe(true)
    const next = new Event('touchend', { bubbles: true, cancelable: true })
    link.dispatchEvent(next)
    expect(next.defaultPrevented).toBe(false)
    wrapper.unmount()
  })
})
