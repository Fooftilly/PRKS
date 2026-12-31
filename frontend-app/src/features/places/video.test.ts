import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { takePlayerSites } from '../player-sites/sites'
import { nextTick } from 'vue'
import { allowPlayer } from '../work/allowed-players'
import WorkVideoPane from '../work/WorkVideoPane.vue'
import { expectPlaceInFile, followPlaceLink, movePlaceToMergedFile, openPlaces, takePageOnOpen, takePlaceOnOpen } from './open'
import type { SourcePlace } from './place'

const alert = vi.fn()
const sent = vi.fn()
let owners: object[] = []

beforeEach(() => {
  takePlayerSites({ off: [], added: [] })
  allowPlayer('youtube', true)
  vi.useFakeTimers()
  window.prksAlertMessage = alert
  window.prksForEachLiveTabContext = (visit) => { owners.forEach((owner) => { visit(owner) }) }
  window.prksWorkspacePaneFits = () => true
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
})
afterEach(() => {
  allowPlayer('youtube', false)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  owners = []
  document.body.replaceChildren()
  for (const name of ['prksAlertMessage', 'prksForEachLiveTabContext', 'prksWorkspacePaneFits', 'prksPdfPageNow', 'prksShowPdfPage'] as const) delete window[name]
})

const owner = (tabId: string, id: string, root: Element, title = id) => ({ tabId, root, getEntity: () => ({ id, title }) })

function video(tabId = 'tab-1', id = 'W-1', place: SourcePlace | null = null) {
  const pane = mount(WorkVideoPane, {
    props: { source: { provider: 'youtube', providerId: 'abcdefghijk', sourceUrl: '' }, place },
    attachTo: document.body.appendChild(document.createElement('div')),
  })
  const frame = pane.get('iframe').element
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((text: string, origin: string) => { sent(JSON.parse(text), origin) }) as never)
  owners.push(owner(tabId, id, pane.element.parentElement!))
  const tell = (info: unknown, origin = 'https://www.youtube.com', source: Window | null = frame.contentWindow) =>
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'infoDelivery', info }), origin, source }))
  return { pane, frame, tell }
}

const link = (href: string, place: string) => {
  const a = document.createElement('a')
  a.href = href
  a.dataset.prksPlace = place
  return a
}
const commands = () => sent.mock.calls.filter(([message]) => message.event === 'command').map(([message]) => [message.func, ...message.args])

describe('the time of a video', () => {
  it('is known again after the site was switched off and on', async () => {
    const { pane } = video()
    takePlayerSites({ off: ['youtube'], added: [] })
    await nextTick()
    expect(pane.find('iframe').exists()).toBe(false)
    takePlayerSites({ off: [], added: [] })
    await nextTick()
    expect(openPlaces('tab-1')).toMatchObject([{ place: null, icon: 'play' }])
    expect(followPlaceLink(link('#/works/W-1', 't=9'), 'tab-1')).toBe('shown')
    expect(alert).not.toHaveBeenCalled()
  })

  it('comes from the player only', () => {
    const { frame, tell } = video()
    expect(openPlaces('tab-1')).toMatchObject([{ place: null, title: '' }])
    frame.dispatchEvent(new Event('load'))
    vi.advanceTimersByTime(1_000)
    expect(sent.mock.calls).toEqual(Array(3).fill([{ event: 'listening', id: 1, channel: 'widget' }, 'https://www.youtube.com']))
    tell({ currentTime: 9 }, 'https://example.org')
    tell({ currentTime: 9 }, undefined, window)
    expect(openPlaces('tab-1')[0]!.place).toBeNull()
    tell({ currentTime: 754.8, duration: 4000 })
    vi.advanceTimersByTime(5_000)
    expect(sent).toHaveBeenCalledTimes(3)
    expect(openPlaces('tab-1')).toEqual([{ workId: 'W-1', title: '', place: { kind: 'time', from: 754 }, label: '12:34', icon: 'play' }])
  })

  it('stops asking a player that never answers, and after the page is left', () => {
    const { pane, frame } = video()
    frame.dispatchEvent(new Event('load'))
    vi.advanceTimersByTime(60_000)
    expect(sent).toHaveBeenCalledTimes(40)
    frame.dispatchEvent(new Event('load'))
    pane.unmount()
    vi.advanceTimersByTime(60_000)
    expect(sent).toHaveBeenCalledTimes(41)
  })
})

describe('a video of another site', () => {
  const show = (provider: 'vimeo' | 'dailymotion' | 'ted', id: string) => {
    allowPlayer(provider, true)
    const pane = mount(WorkVideoPane, {
      props: { source: { provider, providerId: id, sourceUrl: '' } },
      attachTo: document.body.appendChild(document.createElement('div')),
    })
    allowPlayer(provider, false)
    owners.push(owner('tab-1', 'W-1', pane.element.parentElement!))
    return pane
  }
  const follow = async (time: string) => {
    expect(followPlaceLink(link('#/works/W-1', time), 'tab-1')).toBe('shown')
    await nextTick()
  }

  it('says that its player tells no time', () => {
    show('vimeo', '12')
    expect(openPlaces('tab-1')).toMatchObject([
      { place: null, label: 'Vimeo does not tell PRKS its time. You can type the link yourself.' },
    ])
  })

  it.each([
    ['vimeo', '12', 'https://player.vimeo.com/video/12?autoplay=1#t=30s'],
    ['dailymotion', 'x1', 'https://geo.dailymotion.com/player.html?video=x1&startTime=30'],
  ] as const)('loads the player of %s again for each followed link', async (provider, id, src) => {
    const pane = show(provider, id)
    const frames = new Set([pane.get('iframe').element])
    await follow('t=600')
    frames.add(pane.get('iframe').element)
    await follow('t=30')
    frames.add(pane.get('iframe').element)
    expect(pane.get('iframe').attributes('src')).toBe(src)
    await follow('t=30')
    frames.add(pane.get('iframe').element)
    expect(frames.size).toBe(4)
    expect(alert).not.toHaveBeenCalled()
  })

  it('names the time for TED, whose player takes none, and leaves the video alone', async () => {
    const pane = show('ted', 'clocks')
    const frame = pane.get('iframe').element
    await follow('t=754')
    expect(pane.get('iframe').element).toBe(frame)
    expect(alert).toHaveBeenCalledExactlyOnceWith(
      'The player of TED starts each video from the beginning. Go to 12:34 in the player.', 'PRKS cannot go to 12:34')
  })
})

describe('a link to a place', () => {
  it('moves the video that is on the screen, and says when the video is shorter', () => {
    const { tell } = video()
    tell({ currentTime: 1, duration: 800 })
    expect(followPlaceLink(link('#/works/W-1', 't=754'), 'tab-1')).toBe('shown')
    expect(commands()).toEqual([['seekTo', 754, true], ['playVideo']])
    expect(alert).not.toHaveBeenCalled()
    followPlaceLink(link('#/works/W-1', 't=900'), 'tab-1')
    expect(commands().slice(2)).toEqual([['seekTo', 0, true], ['playVideo']])
    expect(alert).toHaveBeenCalledExactlyOnceWith('The video is 13:20 long. It starts from the beginning.', '15:00 is not in this file')
  })

  it('says when the video ends before the span', () => {
    const { tell } = video('tab-1', 'W-1', { kind: 'time', from: 754, to: 900 })
    tell({ duration: 799.6 })
    expect(commands()).toEqual([['seekTo', 0, true], ['playVideo']])
    expect(alert).toHaveBeenCalledExactlyOnceWith('The video is 13:19 long. It starts from the beginning.', '12:34–15:00 is not in this file')
    followPlaceLink(link('#/works/W-1', 't=754,801'), 'tab-1')
    expect(alert).toHaveBeenCalledTimes(2)
    followPlaceLink(link('#/works/W-1', 't=754,800'), 'tab-1')
    expect(alert).toHaveBeenCalledTimes(2)
    expect(commands().at(-2)).toEqual(['seekTo', 754, true])
  })

  it('shows the start of an open file that cannot have the place', () => {
    const { tell } = video()
    tell({ currentTime: 300, duration: 800 })
    expect(followPlaceLink(link('#/works/W-1', 'page=3'), 'tab-1')).toBe('shown')
    expect(commands()).toEqual([['seekTo', 0, true], ['playVideo']])
    const root = document.createElement('div')
    root.innerHTML = '<div class="work-pdf-pane"></div>'
    const pdf = owner('tab-2', 'W-2', root)
    owners.push(pdf)
    window.prksShowPdfPage = vi.fn(() => true)
    expect(followPlaceLink(link('#/works/W-2', 't=9'), 'tab-1')).toBe('shown')
    expect(window.prksShowPdfPage).toHaveBeenCalledExactlyOnceWith(pdf, 1)
    expect(alert).toHaveBeenCalledTimes(2)
  })

  it('opens a PDF that is not set up yet at the page of the newest link', () => {
    const root = document.createElement('div')
    root.innerHTML = '<div class="work-pdf-pane"><div data-prks-role="pdf-viewer"></div></div>'
    owners.push(owner('tab-2', 'W-2', root))
    window.prksShowPdfPage = vi.fn(() => false)
    expect(followPlaceLink(link('#/works/W-2', 'page=15'), 'tab-1')).toBe('shown')
    expect(followPlaceLink(link('#/works/W-2', 'page=9'), 'tab-1')).toBe('shown')
    expect(alert).not.toHaveBeenCalled()
    expect(takePageOnOpen('W-2', 'tab-2')).toBe(9)
    expect(followPlaceLink(link('#/works/W-2', 't=9'), 'tab-1')).toBe('shown')
    expect(alert).toHaveBeenCalledOnce()
    expect(takePageOnOpen('W-2', 'tab-2')).toBe(1)
  })

  it('moves a video that is still loading once its player listens, and not twice', () => {
    const { frame, tell } = video()
    frame.dispatchEvent(new Event('load'))
    followPlaceLink(link('#/works/W-1', 't=754'), 'tab-1')
    expect(commands()).toEqual([])
    tell(null)
    expect(commands()).toEqual([])
    tell({ duration: 800 })
    tell({ currentTime: 755 })
    expect(commands()).toEqual([['seekTo', 754, true], ['playVideo']])
  })

  it('starts a loading video from the beginning when it is shorter', () => {
    const { frame, tell } = video()
    frame.dispatchEvent(new Event('load'))
    followPlaceLink(link('#/works/W-1', 't=900'), 'tab-1')
    tell({ duration: 800 })
    expect(commands().slice(-2)).toEqual([['seekTo', 0, true], ['playVideo']])
    expect(alert).toHaveBeenCalledOnce()
  })

  it('is a Play for a video that waits for one', () => {
    allowPlayer('youtube', false)
    const { frame } = video('tab-1', 'W-1', { kind: 'time', from: 754 })
    expect(new URL(frame.src).searchParams.get('start')).toBe('754')
  })

  it('opens the player at the time', () => {
    const { frame, tell } = video('tab-1', 'W-1', { kind: 'time', from: 754 })
    const query = new URL(frame.src).searchParams
    expect([query.get('start'), query.get('autoplay')]).toEqual(['754', '1'])
    tell({ duration: 600 })
    expect(commands()).toEqual([['seekTo', 0, true], ['playVideo']])
    expect(alert).toHaveBeenCalledOnce()
  })

  it('shows the page in the pane that has the PDF, else beside the note or here', () => {
    const root = document.createElement('div')
    root.innerHTML = '<div class="work-pdf-pane"></div>'
    const pdf = owner('tab-2', 'W-2', root, 'Tides')
    owners.push(pdf)
    window.prksShowPdfPage = vi.fn(() => true)
    window.prksPdfPageNow = () => ({ page: 3, label: 'iii' })
    expect(followPlaceLink(link('#/works/W-2', 'page=3'), 'tab-1')).toBe('shown')
    expect(window.prksShowPdfPage).toHaveBeenCalledWith(pdf, 3)
    expect(openPlaces('tab-1')).toEqual([{ workId: 'W-2', title: 'Tides', place: { kind: 'page', page: 3 }, label: 'page iii', icon: 'file' }])
    expect(followPlaceLink(link('#/works/W-3', 'page=3'), 'tab-1')).toBe('beside')
    window.prksWorkspacePaneFits = () => false
    expect(followPlaceLink(link('#/works/W-3', 'page=3'), 'tab-1')).toBe('here')
    expect(followPlaceLink(link('#/people/P-3', 'page=3'), 'tab-1')).toBeNull()
  })

  it('goes with a merged file to the file that opens in its place', () => {
    expectPlaceInFile(link('#/works/W-1', 'page=7'), 'tab-1')
    movePlaceToMergedFile('W-1', 'W-2', 'tab-1')
    expect(takePageOnOpen('W-2', 'tab-1')).toBe(7)
    expectPlaceInFile(link('#/works/W-1', 't=9'))
    movePlaceToMergedFile('W-1', 'W-2', 'tab-1')
    expect(takePlaceOnOpen('W-2', 'tab-1', 'video')).toEqual({ kind: 'time', from: 9 })
  })

  it('waits for the file that opens, and says when the file has no such place', () => {
    expectPlaceInFile(link('#/works/W-1', 'page=7'), 'tab-1')
    expect(takePlaceOnOpen('W-1', 'tab-1', 'pdf')).toBeNull()
    expect(takePageOnOpen('W-1', 'tab-1')).toBe(7)
    expectPlaceInFile(link('#/works/W-1', 't=9'), 'tab-1')
    expect(takePlaceOnOpen('W-1', 'tab-1', 'video')).toEqual({ kind: 'time', from: 9 })
    expect(alert).not.toHaveBeenCalled()
    expectPlaceInFile(link('#/works/W-1', 'page=7'), 'tab-1')
    expect(takePlaceOnOpen('W-1', 'tab-1', 'other')).toBeNull()
    expect(takePageOnOpen('W-1', 'tab-1')).toBeNull()
    expect(alert).toHaveBeenCalledExactlyOnceWith('The file has no PDF now. PRKS opened the file.', 'page 7 is not in this file')
  })

  it('opens a PDF at its start for a link to a time', () => {
    expectPlaceInFile(link('#/works/W-1', 't=9'), 'tab-1')
    expect(takePlaceOnOpen('W-1', 'tab-1', 'pdf')).toBeNull()
    expect(alert).toHaveBeenCalledOnce()
    expect(takePageOnOpen('W-1', 'tab-1')).toBe(1)
  })
})
