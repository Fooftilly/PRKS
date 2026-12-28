import { mount } from '@vue/test-utils'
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
