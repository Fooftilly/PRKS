import { expect, it } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { foundExcerpt, holdsPhrase, matchParts } from './found-text'

const marked = (parts: ReturnType<typeof matchParts>) => parts.map(({ text, hit }) => (hit ? `[${text}]` : text)).join('')

it.each([
  ['The subject of experience.', 'EXPERIENCE sub', 'The [subject] of [experience].'],
  ['Šta je svest, naïve?', 'sta naive', '[Šta] je svest, [naïve]?'],
  ['salt marsh', 'salt-marsh', '[salt marsh]'],
  ['The Philosophical Review', '“review” the', '[The] Philosophical [Review]'],
  ['Đurić, Časopis', 'djuric casopis', '[Đurić, Časopis]'],
  ['10.1007/s11098-020', '10.1007/s11098', '[10.1007/s11098]-020'],
  ['O’Neil wrote of it', "o'neil", '[O’Neil] wrote of it'],
  ['Learn C++', 'C++', 'Learn [C]++'],
  ['Mind', '"—" ', 'Mind'],
])('marks the words of a search: %s, %s', (text, query, shown) => {
  expect(marked(matchParts(text, query))).toBe(shown)
})

it('cuts a long text around the first hit', () => {
  const long = `${'before '.repeat(100)}needle ${'after '.repeat(100)}`
  const found = marked(foundExcerpt(long, 'needle', 120))
  expect(found).toMatch(/^…before .*\[needle\] after.*after…$/)
  expect(found.length).toBeLessThan(126)
  expect(marked(foundExcerpt(long, 'before', 60))).toMatch(/^\[before before.*…$/)
  expect(marked(foundExcerpt(long, 'absent', 60))).toMatch(/^before .*before…$/)
  const end = marked(foundExcerpt(`${'before '.repeat(100)}needle`, 'needle', 120))
  expect(end).toMatch(/^…before .*\[needle\]$/)
})

it('cuts a text without spaces, and no character in two', () => {
  const found = foundExcerpt('𠀀'.repeat(300), 'x', 101).map((part) => part.text).join('')
  expect(found).toMatch(/^𠀀+…$/u)
})

it('finds the match inside a long run without spaces', () => {
  const texts = (text: string, query: string) => foundExcerpt(text, query, 400).map((part) => part.text).join('')
  expect(texts(`${'甲'.repeat(500)}乙${'甲'.repeat(500)}`, '乙')).toContain('乙')
  expect(texts(`${'𠀀'.repeat(700)}Çedille${'𠀀'.repeat(700)}`, 'cedille')).toMatch(/^…𠀀+Çedille𠀀+…$/u)
  expect(texts(`${'甲'.repeat(500)}乙`, '乙')).toMatch(/乙$/)
})

it.each([
  ['A course in art-history', 'art history', true],
  ['The chart history', 'art history', false],
  ['Art histories', 'art history', false],
  ['“Art”, history!', '"art history"', true],
  ['Đorđe Krstić', 'djordje krstic', true],
  ['東京大学の歴史', '大学', true],
  ['Mind', '—', false],
])('finds the whole words of a phrase: %s, %s', (text, phrase, held) => {
  expect(holdsPhrase(text, phrase)).toBe(held)
})
