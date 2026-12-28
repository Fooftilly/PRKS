import { flushPromises, mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { readingKeyMove } from '../../../../tools/pdf-viewer/src/reading-keys'
import ShortcutsList from './ShortcutsList.vue'

const KEYS: Record<string, string[]> = {
  'Arrow keys': ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'],
  'Page Down': ['PageDown'],
  'Page Up': ['PageUp'],
  Space: [' '],
  Home: ['Home'],
  End: ['End'],
}
const ALL_KEYS = [...Object.values(KEYS).flat(), 'Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'j', 'k', 'n', 'p']

it('names every key that moves the pages of a PDF', () => {
  const file = mount(ShortcutsList).findAll('section').find(section => section.get('h4').text() === 'In a file')!
  const listed = file.findAll('.shortcuts__combo')
    .map(combo => combo.findAll('kbd').map(key => key.text()))
    .filter(combo => !combo.includes('F') && !combo.includes('F8') && !combo.includes('Alt') && !combo.includes('1'))
    .flatMap(combo => KEYS[combo[combo.length - 1]].map(key => (combo[0] === 'Shift' ? 'Shift+' : '') + key))
  const moves = [false, true].flatMap(shiftKey => ALL_KEYS
    .filter(key => readingKeyMove({ key, shiftKey, ctrlKey: false, altKey: false, metaKey: false }, 800) !== null)
    .map(key => (shiftKey ? 'Shift+' : '') + key))
  expect(listed.sort()).toEqual(moves.sort())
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
