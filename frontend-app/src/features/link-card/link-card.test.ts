import '../../../../frontend/js/research-links.js'
import '../../../../frontend/js/i18n.js'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { takePageOnOpen } from '../places/open'
import LinkCard from './LinkCard.vue'
import { plainLine } from './plain'
import { linkCardContent, linkTarget } from './records'

const WORK = {
  id: 'W-1', title: 'Tides', status: 'Planned', doc_type: 'article', year: '1986', author_text: 'Someone else',
  roles: [{ role_type: 'Author', first_name: 'Ada', last_name: 'Reef' }, { role_type: 'Author', credit_name: 'B. Shoal' }],
  annotations: JSON.stringify([{ type: 9 }, { type: 'highlight' }, { type: 1 }, null]),
}

const link = (html: string) => {
  const holder = document.body.appendChild(document.createElement('p'))
  holder.innerHTML = html
  return holder.firstElementChild as HTMLElement
}
const LINK = '<a class="wiki-link-internal" href="#/works/W-1" title="Hint">the tides</a>'

describe('where a link leads', () => {
  it('reads the record, or the name that was typed', () => {
    const target = (html: string) => linkTarget(link(html))
    expect(target(LINK)).toEqual({ kind: 'work', id: 'W-1' })
    expect(target('<a class="wiki-link-internal" href="#/people/P-1">x</a>')).toEqual({ kind: 'person', id: 'P-1' })
    expect(target('<a class="wiki-link-internal" href="#/search?q=Same%20name">x</a>')).toEqual({ typed: 'Same name' })
    expect(target('<span class="wiki-link-unresolved">[[Tide|the tide]]</span>')).toEqual({ typed: 'Tide' })
    expect(target('<a class="wiki-link-internal" href="#/works/W-1?x=1">x</a>')).toEqual({ kind: 'work', id: 'W-1' })
    expect(target('<a class="wiki-link-internal" href="#/concepts/C-1">x</a>')).toEqual({ kind: 'concept', id: 'C-1' })
    expect(target('<a class="wiki-link-internal" href="#/arguments/A-1">x</a>')).toEqual({ kind: 'argument', id: 'A-1' })
    expect(target('<a class="wiki-link-internal" href="#/works/%E0">x</a>')).toBeNull()
    expect(target('<a class="wiki-link-internal" href="#/works/W-1/x">x</a>')).toBeNull()
  })
})

describe('what a card shows', () => {
  it('has the facts of each kind of record', () => {
    expect(linkCardContent('work', WORK)).toMatchObject({ title: 'Tides', credit: 'Ada Reef and B. Shoal', facts: '2 highlights', status: 'Planned' })
    expect(linkCardContent('work', { ...WORK, roles: [], annotations: 'broken' })).toMatchObject({ credit: 'Someone else', facts: '' })
    expect(linkCardContent('person', {
      id: 'P-1', first_name: 'Ada', last_name: 'Reef', birth_date: '1903', about: 'A **pilot**.\n\nMore.', groups: [],
      works: [{ id: 'W-1', role_type: 'Author' }, { id: 'W-1', role_type: 'Editor' }],
    })).toMatchObject({ title: 'Ada Reef', text: 'A pilot.', facts: '1 file' })
    expect(linkCardContent('concept', { id: 'C-1', name: 'Tide', description: 'The *rise* of the sea' }))
      .toMatchObject({ title: 'Tide', text: 'The rise of the sea' })
    expect(linkCardContent('argument', { id: 'A-1', name: 'Claim', kind: 'stance', main_text: 'No.', targets: [{ id: 'A-2', name: 'Other', type: 'argument' }] }))
      .toMatchObject({ kicker: 'Stance', text: 'No.', facts: 'Responds to Other' })
  })

  it('takes the signs of Markdown off the first paragraph', () => {
    expect(plainLine('> See [[concept:Value]], [[work:W-1|the book]] and [a page](https://example.test).\n> `x` snake_case_name 2*3*4\n\nNext'))
      .toBe('See Value, the book and a page. x snake_case_name 2*3*4')
  })
})

describe('the card', () => {
  let wrapper: VueWrapper
  const read = vi.fn()
  const card = () => document.querySelector<HTMLElement>('[data-prks-link-card]')
  const over = (el: Element) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
  const press = (el: Element, type: string) =>
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
  const key = (el: Element, name: string) => {
    if (el instanceof HTMLElement) el.focus()
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
    el.dispatchEvent(event)
    return event
  }
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    await flushPromises()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    read.mockReset().mockResolvedValue({ record: WORK, gone: false })
    window.prksRecordPreview = read
    window.prksNavigate = vi.fn()
    window.prksWorkspaceSplitFits = () => true
    window.prksContextFromElement = () => ({
      tabId: 'tab-2', getResource: (name) => name === 'wikiWorkMap' ? { names: new Map([['W-9', 'Tides of the bay']]) } : null,
    })
    wrapper = mount(LinkCard, { attachTo: document.body })
  })
  afterEach(() => {
    wrapper.unmount()
    vi.useRealTimers()
    document.body.replaceChildren()
    for (const name of ['prksRecordPreview', 'prksNavigate', 'prksWorkspaceSplitFits', 'prksContextFromElement'] as const) delete window[name]
  })

  it('opens when the mouse rests on a link, not when it passes over', async () => {
    const [first, second] = [link(LINK), link(LINK)]
    over(first)
    await pass(200)
    over(second)
    await pass(200)
    over(document.body)
    await pass(1_000)
    expect(read).not.toHaveBeenCalled()
    over(first)
    await pass(400)
    expect(card()?.textContent).toContain('Tides')
    expect(card()?.contains(document.activeElement)).toBe(false)
    expect(first.title).toBe('')
  })

  it('stays while the pointer is in it, and closes after', async () => {
    const from = link(LINK)
    over(from)
    await pass(400)
    over(document.body)
    await pass(100)
    over(card()!.querySelector('button')!)
    await pass(1_000)
    expect(card()).not.toBeNull()
    over(document.body)
    await pass(250)
    expect(card()).toBeNull()
    expect(from.title).toBe('Hint')
  })

  it('does not open when the user went on before the record was read', async () => {
    const from = link(LINK)
    const other = document.body.appendChild(document.createElement('button'))
    let answer!: () => void
    const late = () => read.mockReturnValueOnce(new Promise((done) => { answer = () => done({ record: WORK, gone: false }) }))
    const leave: [() => void, () => void][] = [
      [() => over(from), () => over(document.body)],
      [() => over(from), () => key(from, 'Escape')],
      [() => over(from), () => press(document.body, 'pointerdown')],
      [() => key(from, ' '), () => other.focus()],
    ]
    for (const [open, away] of leave) {
      late()
      from.focus()
      const reads = read.mock.calls.length
      open()
      await pass(read.mock.calls.length > reads ? 10 : 410)
      away()
      await pass(250)
      answer()
      await pass(1_000)
      expect(card()).toBeNull()
      over(document.body)
    }
    expect(document.activeElement).toBe(other)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('opens with Space, gives the focus back with Escape, and not by focus alone', async () => {
    const from = link(LINK)
    from.focus()
    await pass(1_000)
    expect(card()).toBeNull()
    expect(key(from, ' ').defaultPrevented).toBe(true)
    await pass(0)
    expect(document.activeElement?.textContent).toContain('Open')
    expect(key(document.activeElement!, 'Escape').defaultPrevented).toBe(true)
    await pass(0)
    expect(card()).toBeNull()
    expect(document.activeElement).toBe(from)
  })

  it('opens the record in the pane of the note, or beside it', async () => {
    const from = link(LINK)
    for (const [at, target] of ['current', 'tile'].entries()) {
      key(from, ' ')
      await pass(0)
      card()!.querySelectorAll('button')[at]!.click()
      expect(window.prksNavigate).toHaveBeenLastCalledWith('#/works/W-1', { target, tabId: 'tab-2' })
    }
  })

  it('opens a file at the place that the link names', async () => {
    const from = link('<a class="wiki-link-internal" href="#/works/W-1" data-prks-place="page=7">page 7</a>')
    for (const at of [0, 1]) {
      key(from, ' ')
      await pass(0)
      card()!.querySelectorAll('button')[at]!.click()
      vi.mocked(window.prksNavigate!).mock.lastCall![1]!.onTab?.('tab-3')
      expect(takePageOnOpen('W-1', at ? 'tab-3' : 'tab-2')).toBe(7)
    }
  })

  it('opens with a long press, which does not follow the link', async () => {
    const from = link(LINK)
    press(from, 'pointerdown')
    await pass(500)
    expect(card()).not.toBeNull()
    press(from, 'pointerup')
    from.focus()
    await pass(20)
    expect(card()).not.toBeNull()
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    from.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    key(from, 'Escape')
    await pass(0)

    press(from, 'pointerdown')
    await pass(100)
    press(from, 'pointerup')
    const tap = new MouseEvent('click', { bubbles: true, cancelable: true })
    from.addEventListener('click', (event) => expect(event.defaultPrevented).toBe(false))
    from.addEventListener('click', (event) => event.preventDefault())
    from.dispatchEvent(tap)
    await pass(1_000)
    expect(card()).toBeNull()
  })

  it('says that a link leads nowhere, and offers similar names', async () => {
    const from = link('<span class="wiki-link-unresolved" role="button" tabindex="0" title="No file or person has this name">[[Tides of the bey]]</span>')
    key(from, 'Enter')
    await pass(0)
    expect(card()!.textContent).toContain('No file or person has this name')
    expect(Array.from(card()!.querySelectorAll('button'), (el) => el.textContent)).toEqual(['Tides of the bay'])
    expect(read).not.toHaveBeenCalled()
  })

  it('tells a deleted record from one that is not on this device', async () => {
    const from = link(LINK)
    read.mockResolvedValueOnce({ record: null, gone: true })
    key(from, ' ')
    await pass(0)
    expect(card()!.textContent).toContain('This link leads to nothing in the Library.')
    expect(card()!.textContent).not.toContain('Open')
    key(from, 'Escape')
    read.mockRejectedValueOnce(new Error('offline'))
    key(from, ' ')
    await pass(0)
    expect(card()!.textContent).toContain('This record is not on this device.')
    expect(card()!.textContent).toContain('Open')
  })

  it('closes when the user goes to another page', async () => {
    const from = link(LINK)
    key(from, ' ')
    await pass(0)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await pass(0)
    expect(card()).toBeNull()
  })
})
