import { describe, expect, it } from 'vitest'
import { splitName } from './person-name'

describe('a name typed as one text', () => {
  it.each([
    ['Ana Čolić', 'Ana', 'Čolić'],
    ['  Ana   Maria Čolić ', 'Ana Maria', 'Čolić'],
    ['Čolić, Ana Maria', 'Ana Maria', 'Čolić'],
    ['Čolić,', '', 'Čolić'],
    ['Simone de Beauvoir', 'Simone', 'de Beauvoir'],
    ['Johann van der Example', 'Johann', 'van der Example'],
    ['de Beauvoir', '', 'de Beauvoir'],
    ['ada exampel', 'ada', 'exampel'],
    ['Plato', '', 'Plato'],
    ['', '', ''],
  ])('%s', (typed, first, last) => {
    expect(splitName(typed)).toEqual({ first_name: first, last_name: last })
  })
})
