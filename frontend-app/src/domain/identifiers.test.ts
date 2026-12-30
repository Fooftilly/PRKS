import { expect, it } from 'vitest'
import { readIdentifier } from './identifiers'

it.each([
  ['10.2307/2183914', 'doi', '10.2307/2183914'],
  [' doi: 10.1002/(SICI)1097-4679(199901)55:1<1::AID-JCLP1>3.0.CO;2-4 ', 'doi', '10.1002/(SICI)1097-4679(199901)55:1<1::AID-JCLP1>3.0.CO;2-4'],
  ['https://doi.org/10.2307/2183914', 'doi', '10.2307/2183914'],
  ['dx.doi.org/10.1000%2Ftide', 'doi', '10.1000/tide'],
  ['https://doi.org/10.1000/tide.pdf', 'doi', '10.1000/tide.pdf'],
  ['https://www.jstor.org/stable/10.2307/2183914?seq=1', 'doi', '10.2307/2183914'],
  ['https://journals.example.org/articles/10.3389/coast.2012.00001/full#h2', 'doi', '10.3389/coast.2012.00001'],
  ['0195117891', 'isbn', '9780195117899'],
  ['0-8044-2957-X', 'isbn', '9780804429573'],
  ['9780195117899', 'isbn', '9780195117899'],
  ['ISBN-13: 978-0-19-511789-9', 'isbn', '9780195117899'],
])('reads %s', (text, kind, value) => {
  expect(readIdentifier(text)).toEqual({ kind, value })
})

it.each(['', 'tide', '10.2307', '9780195117898', '0195117892', '1234567890', '978-0-19-511789-9 978-0-19-511789-9',
  'https://example.org/about', 'https://doi.org/', 'https://doi.org/10.1000/%E0%A4%A', 'see 10.1000/tide'])('reads nothing in "%s"', (text) => {
  expect(readIdentifier(text)).toBeNull()
})
