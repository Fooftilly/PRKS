import docTypes from '../../../frontend/js/doc-types.js?raw'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { creditLine, drawnCover, shorten, titleLines, type DrawnCover } from './drawn-cover'
import PrksDrawnCover from './PrksDrawnCover.vue'
import PrksWorkCard from './PrksWorkCard.vue'
import PrksWorkList from './PrksWorkList.vue'
import { chooseAnimations } from '../motion'

const TYPES = [...docTypes
  .matchAll(/value: '(\w+)'.*color: '(#\w{6})', border: '(#\w{6})'/g)].map(([, value, color, border]) => ({ value, label: value, color, border }))

function luminance(colour: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16) / 255)
    .map((part) => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (one: string, other: string) => {
  const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b)
  return (light + 0.05) / (dark + 0.05)
}
const types = () => vi.stubGlobal('prksDocTypeMeta', (value: unknown) => TYPES.find((type) => type.value === value) ?? TYPES.find((type) => type.value === 'misc'))

afterEach(() => {
  vi.unstubAllGlobals()
  chooseAnimations('system')
})

describe('drawn cover', () => {
  it('has readable text for each document type', () => {
    types()
    expect(TYPES.length).toBeGreaterThan(15)
    for (const { value } of TYPES) {
      const { paper, ink } = drawnCover('Dialogues', value)
      expect(contrast(paper, ink), value).toBeGreaterThanOrEqual(4.5)
    }
    const video = mount(PrksDrawnCover, { props: { title: 'Debate', video: true } })
    expect(contrast(video.get('rect').attributes('fill')!, video.get('text').element.parentElement!.getAttribute('fill')!)).toBeGreaterThanOrEqual(4.5)
  })

  it('is the same for the same title and type, and differs between titles', () => {
    types()
    expect(drawnCover('Čitanje', 'book')).toEqual(drawnCover('Čitanje'.normalize('NFD'), 'book'))
    const [book, article] = ['book', 'article'].map((type) => drawnCover('Dialogues', type)) as [DrawnCover, DrawnCover]
    expect([article.art, article.paper === book.paper]).toEqual([book.art, false])
    expect(new Set(Array.from({ length: 60 }, (_, i) => drawnCover(`Title ${i}`, 'book').art)).size).toBeGreaterThan(30)
    expect(drawnCover('Dialogues', null)).toEqual(drawnCover('Dialogues', 'misc'))
  })

  it('tells two videos apart without their titles', () => {
    types()
    const art = (title: string) => mount(PrksDrawnCover, { props: { title, video: true } }).get('.drawn-cover__art').html()
    expect(new Set(Array.from({ length: 30 }, (_, i) => art(`Lecture ${i}`))).size).toBeGreaterThan(15)
    expect(art('Debate')).toBe(art('Debate'))
  })

  it('breaks the title into at most four lines that fit', () => {
    expect(titleLines('Critique and critique: a study of evidence')).toEqual(['Critique and', 'critique: a', 'study of', 'evidence'])
    expect(titleLines('One two three four five six seven eight nine ten eleven twelve thirteen').at(-1)).toMatch(/…$/)
    expect(titleLines('Wissenschaftsgeschichte')).toEqual(['Wissenschafts-', 'geschichte'])
    expect(titleLines('World War Women')).toEqual(['World War', 'Women'])
    expect(titleLines('COMMUNICATION')).toEqual(['COMMUNICAT-', 'ION'])
    expect(titleLines('言語接触と社会の歴史についての研究')).toEqual(['言語接触と社会の', '歴史についての研', '究'])
    expect(titleLines('x'.repeat(4000))).toHaveLength(4)
    expect(shorten('A name that is too long', 12)).toBe('A name th…')
  })

  it('keeps the year when the name is too long', () => {
    expect(creditLine('Ana Lee', '1951')).toBe('Ana Lee · 1951')
    expect(creditLine('Friedrich Nietzsche', '1886')).toBe('Friedrich Ni… · 1886')
    expect(creditLine('Simone de Beauvoir', '1949')).toBe('Simone de B… · 1949')
    expect(creditLine('Ana Lee', '')).toBe('Ana Lee')
    expect(creditLine('', '1949')).toBe('1949')
  })

  it('writes a title from right to left from the right edge', () => {
    const cover = mount(PrksDrawnCover, { props: { title: 'תולדות הפילוסופיה' } })
    expect(cover.get('.drawn-cover__text').attributes('direction')).toBe('rtl')
    expect(cover.get('text').attributes('x')).toBe('107')
  })
})

describe('covers on cards', () => {
  const card = (work: object, options = {}) => mount(PrksWorkCard, { props: { work, options } })

  it('stands under a picture and in place of a missing one, hidden from screen readers', () => {
    const pdf = { id: 'W-1', title: 'Paper', file_path: '/api/assets/AS-1/content', author_text: 'Ana Lee', year: '1951' }
    for (const wrapper of [card(pdf), card(pdf, { suppressThumbnail: true })]) {
      const cover = wrapper.get('.work-card__thumb .drawn-cover')
      expect(cover.attributes('aria-hidden')).toBe('true')
      expect(cover.text()).toContain('Ana Lee · 1951')
      expect(cover.find('.drawn-cover__frame').exists()).toBe(false)
    }
  })

  it('tells an entry without a file and a video apart', () => {
    expect(card({ id: 'W-2', title: 'Entry' }).find('.drawn-cover__frame').exists()).toBe(true)
    expect(card({ id: 'W-3', title: 'Talk', source_kind: 'audio' }).find('.drawn-cover__frame').exists()).toBe(false)
    expect(card({ id: 'W-4', title: 'Debate', source_kind: 'video' }).find('.drawn-cover circle').exists()).toBe(true)
  })

  it('names the author without a label, also where the card leaves the name out', () => {
    const card = (options: object) => mount(PrksWorkCard, { props: { work: { id: 'W-1', title: 'One', author_text: 'Nagel', year: '1974' }, options } }).get('.drawn-cover__text').text()
    expect(card({})).toContain('Nagel · 1974')
    for (const credit of ['', 'Hume']) expect(card({ credit })).toBe(card({}))
  })

  it('comes in once when the list opens, and never with reduced animations', async () => {
    const finish = vi.fn()
    const animate = vi.fn(() => ({ finish }))
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
    Object.defineProperty(SVGElement.prototype, 'animate', { value: animate, configurable: true })
    const open = (rows: object[]) => mount({
      components: { PrksWorkCard, PrksWorkList },
      props: ['rows'],
      template: '<div><PrksWorkList v-slot="{ row }" :rows="rows" :row-key="(row) => row.id"><PrksWorkCard :work="row" /></PrksWorkList></div>',
    }, { props: { rows } })
    try {
      const list = open([{ id: 'W-1', title: 'One' }, { id: 'W-2', title: 'Two' }])
      expect(animate).toHaveBeenCalledTimes(2)
      await list.setProps({ rows: [{ id: 'W-3', title: 'Three' }] })
      expect(animate).toHaveBeenCalledTimes(2)
      expect(finish).not.toHaveBeenCalled()
      chooseAnimations('reduced')
      expect(finish).toHaveBeenCalledTimes(2)
      open([{ id: 'W-1', title: 'One' }])
      expect(animate).toHaveBeenCalledTimes(2)
    } finally {
      Reflect.deleteProperty(SVGElement.prototype, 'animate')
    }
  })
})
