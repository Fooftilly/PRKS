import { afterEach, expect, it, vi } from 'vitest'
import '../../../frontend/js/research-links.js'
import uiSource from '../../../frontend/js/ui.js?raw'
import groupsSource from '../../../frontend/js/components/people-groups.js?raw'

type SearchableCombobox = (inputId: string, resultsId: string, hiddenId: string, type: 'person') => void

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

it('keeps the list open when focus returns before the blur closes it', () => {
  vi.useFakeTimers()
  window.eval(uiSource)
  vi.stubGlobal('allPersons', [{ id: 'P-1', first_name: 'Ada', last_name: 'Byron' }])
  document.body.innerHTML = '<input id="member"><div id="rows" class="hidden"></div><input id="member-id" type="hidden"><button id="next"></button>'
  ;(window as unknown as { initSearchableCombobox: SearchableCombobox })
    .initSearchableCombobox('member', 'rows', 'member-id', 'person')
  const input = document.getElementById('member') as HTMLInputElement
  const rows = document.getElementById('rows') as HTMLElement
  input.focus()
  expect(rows.textContent).toContain('Ada Byron')
  input.blur()
  input.focus()
  vi.advanceTimersByTime(1000)
  expect(rows.classList).not.toContain('hidden')
  document.getElementById('next')?.focus()
  vi.advanceTimersByTime(1000)
  expect(rows.classList).toContain('hidden')
})

it('lists the Person spelled as typed first', () => {
  window.eval(uiSource)
  vi.stubGlobal('allPersons', [
    { id: 'P-1', first_name: 'Ana', last_name: 'Šešić' },
    { id: 'P-2', first_name: 'Ana', last_name: 'Sesic' },
  ])
  document.body.innerHTML = '<input id="member"><div id="rows" class="hidden"></div><input id="member-id" type="hidden">'
  ;(window as unknown as { initSearchableCombobox: SearchableCombobox })
    .initSearchableCombobox('member', 'rows', 'member-id', 'person')
  const names = (typed: string) => {
    const input = document.getElementById('member') as HTMLInputElement
    input.value = typed
    input.dispatchEvent(new Event('input'))
    return [...document.querySelectorAll('#rows .result-item__primary')].map((row) => row.textContent)
  }
  expect(names('ana sesic')).toEqual(['Ana Sesic', 'Ana Šešić'])
  expect(names('ana šešić')).toEqual(['Ana Šešić', 'Ana Sesic'])
})

it('lists the Group spelled as typed first', async () => {
  window.eval(uiSource)
  window.eval(groupsSource)
  vi.stubGlobal('allGroups', [{ id: 'G-1', name: 'Škola' }, { id: 'G-2', name: 'Skola' }])
  vi.stubGlobal('prksEnsureAllGroupsCache', async () => {})
  document.body.innerHTML = '<input id="group"><div id="rows" class="hidden"></div>'
  const input = document.getElementById('group') as HTMLInputElement
  ;(window as unknown as { prksBindGroupSearchComboboxElements: (...args: unknown[]) => void })
    .prksBindGroupSearchComboboxElements(input, document.getElementById('rows'), {
      excludedIds: () => new Set(), isLive: () => true, onPick: vi.fn(),
    })
  const names = async (typed: string) => {
    input.value = typed
    input.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(document.querySelectorAll('#rows .result-item')).toHaveLength(2))
    return [...document.querySelectorAll('#rows .result-item')].map((row) => row.textContent)
  }
  expect(await names('skola')).toEqual(['Skola', 'Škola'])
  expect(await names('škola')).toEqual(['Škola', 'Skola'])
})
