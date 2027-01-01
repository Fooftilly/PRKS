import { flushPromises, mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { readingKeyMove } from '../../../../tools/pdf-viewer/src/reading-keys'
import { sentenceMove } from '../../../../tools/pdf-viewer/src/sentence-walk'
import ShortcutsList from './ShortcutsList.vue'

const KEYS: Record<string, string[]> = {
  'Arrow keys': ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'],
  'Page Down': ['PageDown'],
  'Page Up': ['PageUp'],
  Space: [' '],
  Home: ['Home'],
  End: ['End'],
}
const ARROWS: Record<string, string> = { '↓': 'ArrowDown', '↑': 'ArrowUp', '→': 'ArrowRight', '←': 'ArrowLeft' }
const ALL_KEYS = [...Object.values(KEYS).flat(), 'Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'j', 'k', 'n', 'p']

it('names every key that moves the pages of a PDF', () => {
  const file = mount(ShortcutsList).findAll('section').find(section => section.get('h4').text() === 'In a file')!
  const combos = file.findAll('.shortcuts__combo').map(combo => combo.findAll('kbd').map(key => key.text()))
  const listed = combos
    .filter(combo => combo[combo.length - 1] in KEYS)
    .flatMap(combo => KEYS[combo[combo.length - 1]].map(key => (combo[0] === 'Shift' ? 'Shift+' : '') + key))
  const that = (moves: (press: { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }) => boolean) =>
    [false, true].flatMap(shiftKey => ALL_KEYS
      .filter(key => moves({ key, shiftKey, ctrlKey: false, altKey: false, metaKey: false }))
      .map(key => (shiftKey ? 'Shift+' : '') + key)).sort()
  expect(listed.sort()).toEqual(that(press => readingKeyMove(press, 800) !== null))
  const bySentence = combos
    .filter(combo => combo[combo.length - 1] in ARROWS && !combo.includes('Alt'))
    .map(combo => (combo[0] === 'Shift' ? 'Shift+' : '') + ARROWS[combo[combo.length - 1]])
  expect(bySentence.sort()).toEqual(that(press => sentenceMove(press) !== null))
})

it('names the signs of the keyboard in use, and the place of the keys where the browser does not know them', async () => {
  const combos = (list: ReturnType<typeof mount>) => list.findAll('.shortcuts__combo').map((combo) => combo.text())
  const unknown = mount(ShortcutsList)
  await flushPromises()
  expect(combos(unknown)).toContain('CtrlAlt]')
  expect(unknown.text()).toContain('to the right of P')

  Object.defineProperty(navigator, 'keyboard', {
    configurable: true,
    value: { getLayoutMap: async () => new Map([['BracketLeft', 'š'], ['BracketRight', 'đ']]) },
  })
  try {
    const serbian = mount(ShortcutsList)
    await flushPromises()
    expect(combos(serbian)).toEqual(expect.arrayContaining(['CtrlAltĐ', 'CtrlAltŠ']))
    expect(combos(serbian).join()).not.toMatch(/[[\]]/)
    expect(serbian.text()).not.toContain('to the right of P')
  } finally {
    delete (navigator as { keyboard?: unknown }).keyboard
  }
})
