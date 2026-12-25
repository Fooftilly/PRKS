import { afterEach, expect, it, vi } from 'vitest'
import '../../../frontend/js/research-links.js'
import uiSource from '../../../frontend/js/ui.js?raw'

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
