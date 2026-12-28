import '../../../../frontend/js/shortcut-letter.js'
import { expect, it } from 'vitest'

const letter = (key: string, code: string) => window.prksShortcutLetter?.(new KeyboardEvent('keydown', { key, code }))

it.each([
  ['US', 'k', 'KeyK', 'k'],
  ['US with Shift', 'K', 'KeyK', 'k'],
  ['Serbian Cyrillic', 'к', 'KeyK', 'k'],
  ['Serbian Cyrillic', 'ф', 'KeyF', 'f'],
  ['Serbian Cyrillic with Caps Lock', 'П', 'KeyP', 'p'],
  ['Greek', 'κ', 'KeyK', 'k'],
  ['Serbian Latin (QWERTZ), printed Z', 'z', 'KeyY', 'z'],
  ['French AZERTY, printed A', 'a', 'KeyQ', 'a'],
  ['Serbian Latin, printed Č', 'č', 'Semicolon', 'č'],
  ['Serbian Cyrillic, a letter on the key of a sign', 'ч', 'Semicolon', ''],
  ['a sign', '/', 'Slash', ''],
  ['Enter', 'Enter', 'Enter', ''],
  ['a dead key', 'Dead', 'KeyK', ''],
])('%s: %s on %s is "%s"', (_layout, key, code, expected) => {
  expect(letter(key, code)).toBe(expected)
})

it('reads the place of the key when Option types another letter on a Mac', () => {
  const press = new KeyboardEvent('keydown', { key: 'ƒ', code: 'KeyF', altKey: true, metaKey: true })
  expect(window.prksShortcutLetter?.(press)).toBe('f')
})
