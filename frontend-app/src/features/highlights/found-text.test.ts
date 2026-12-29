import { expect, it } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { foundExcerpt, foundParts } from './found-text'

const marked = (parts: ReturnType<typeof foundParts>) => parts.map(({ text, hit }) => (hit ? `[${text}]` : text)).join('')

it('marks the words of the search without accents and case', () => {
  expect(marked(foundParts('The subject of experience.', 'EXPERIENCE sub'))).toBe('The [subject] of [experience].')
  expect(marked(foundParts('Šta je svest, naïve?', 'sta naive'))).toBe('[Šta] je svest, [naïve]?')
  expect(marked(foundParts('salt marsh', 'salt-marsh'))).toBe('[salt marsh]')
  expect(marked(foundParts('Nothing', '"'))).toBe('Nothing')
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
