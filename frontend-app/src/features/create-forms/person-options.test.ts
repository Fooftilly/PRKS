import { beforeEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { newPersonNamed, peopleNamed } from './person-options'

beforeEach(() => { vi.stubGlobal('prksGenerateEntityId', () => 'P-1') })

it('reads a name as the DOI lookup and as people write it', () => {
  for (const [typed, first, last] of [
    ['Research Group,', '', 'Research Group'], ['Čolić, Ana', 'Ana', 'Čolić'], ['Ana Maria Čolić', 'Ana Maria', 'Čolić'],
    ['Plato', '', 'Plato'],
  ]) expect(newPersonNamed(typed)).toEqual({ id: 'P-1', first_name: first, last_name: last })
  const group = { id: 'P-2', first_name: '', last_name: 'Research Group' }
  expect(peopleNamed([group], 'Research Group,')).toEqual([group])
})
